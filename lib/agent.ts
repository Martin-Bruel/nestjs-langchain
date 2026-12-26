import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { createAgent, initChatModel } from 'langchain';
import type { z, ZodType } from 'zod';
import {
  AGENT_NAME_TOKEN,
  MODULE_OPTIONS_TOKEN,
  UNNAMED_AGENT,
} from './langchain.module-definition.js';
import {
  LangChainModuleOptions,
  ModelOption,
} from './interfaces/langchain-module-options.interface.js';
import { CompletedRun } from './interfaces/completed-run.interface.js';
import { RunOptions } from './interfaces/run-options.interface.js';
import {
  ToolDiscoveryService,
  toolErrors,
  unknownTools,
} from './tools/index.js';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { LOG_CONTEXT, RunReporter } from './logging/index.js';
import { DEFAULT_RECURSION_LIMIT } from './constants.js';
import { effectiveContext } from './context/index.js';
import {
  asModelErrorHandler,
  callerRecursionLimit,
  isRecursionLimit,
  runCallbacks,
  stoppingSignal,
  summariseRun,
  UsageAside,
} from './run/index.js';
import { outputConfig, RunOutput, structuredOutput } from './output/index.js';
import { AgentRunError, toRunError } from './errors/index.js';
import {
  agentNotBootstrapped,
  agentPrefix,
  agentRunFailed,
  duplicateAgentName,
  invalidRecursionLimit,
  modelNeverReplied,
  modelNotBuilt,
  modelReplyEmpty,
  notAChatModel,
} from './errors/messages.js';

// Derived, not imported from `@langchain/core`. See #52.
type AgentModel = Parameters<typeof createAgent>[0]['model'];
type ChatModel = Exclude<AgentModel, string>;
type Graph = ReturnType<typeof createAgent>;
type AgentState = Awaited<ReturnType<Graph['invoke']>>;

/**
 * One agent, registered through `LangChainModule`. Inject it directly for the
 * unnamed agent, or with `@InjectAgent(name)` for a named one.
 *
 * @example
 * ```ts
 * constructor(private readonly agent: Agent) {}
 *
 * async ask(question: string): Promise<string> {
 *   const { output } = await this.agent.run(question);
 *   return output;
 * }
 * ```
 */
@Injectable()
export class Agent implements OnModuleInit {
  // Assembled in `onModuleInit`, once every tool module's providers exist.
  #graph?: Graph;
  // Without a context, since Nest appends the instance's to each call's own.
  private readonly logger = new Logger();
  private readonly prefix: string;
  private readonly reporter: RunReporter;

  /** @internal Built by `LangChainModule`, never by hand. */
  constructor(
    @Inject(MODULE_OPTIONS_TOKEN)
    private readonly options: LangChainModuleOptions,
    @Inject(AGENT_NAME_TOKEN)
    private readonly agentName: string,
    private readonly toolDiscovery: ToolDiscoveryService,
    private readonly discovery: DiscoveryService,
  ) {
    this.prefix = agentPrefix(agentName);
    this.reporter = new RunReporter({
      logger: this.logger,
      agent: agentName,
      prefix: this.prefix,
      observer: options.observer,
    });
  }

  /**
   * Called by Nest: builds the agent, once the tool modules' providers exist.
   *
   * @internal
   */
  async onModuleInit() {
    this.assertUniqueName();

    const { recursionLimit } = this.options;

    if (!isRecursionLimit(recursionLimit)) {
      throw new Error(invalidRecursionLimit(this.prefix, recursionLimit));
    }

    const tools = await this.toolDiscovery.getToolsFromModules(
      this.options.tools ?? [],
      this.reporter,
    );

    this.#graph = createAgent({
      model: await this.resolveModel(this.options.model),
      tools,
      systemPrompt: this.options.systemPrompt,
      contextSchema: this.options.contextSchema,
      // The first wraps the next: `toolErrors` sits right around the tool,
      // `structuredOutput` right around the model.
      middleware: [
        unknownTools(
          this.reporter,
          tools.map((tool) => tool.name),
        ),
        toolErrors(this.reporter),
        structuredOutput(),
      ],
    }).withConfig({
      // Traces and callbacks tell agents apart; the unnamed one keeps
      // LangGraph's name. See #235.
      runName: this.agentName === UNNAMED_AGENT ? undefined : this.agentName,
      metadata: { agent: this.agentName },
    });

    this.logger.log(
      `${this.prefix}ready with ${tools.length} tool${tools.length === 1 ? '' : 's'}`,
      LOG_CONTEXT,
    );
  }

  // Every registration provides its own name, so a name found twice in the
  // container is two agents behind one token.
  private assertUniqueName(): void {
    const registered = this.discovery
      .getProviders()
      .filter(
        ({ token, instance }) =>
          token === AGENT_NAME_TOKEN && instance === this.agentName,
      );

    if (registered.length > 1) {
      throw new Error(
        duplicateAgentName(
          this.agentName === UNNAMED_AGENT ? undefined : this.agentName,
        ),
      );
    }
  }

  /**
   * Build the model from its configuration, or hand back the instance the
   * caller already built. Recognised by the members `createAgent` checks,
   * never by `instanceof`, which two copies of `@langchain/core` break.
   * See #52.
   *
   * @param option The `model` option.
   * @returns The model `createAgent` receives.
   */
  private async resolveModel(option: ModelOption): Promise<AgentModel> {
    // The types forbid a primitive, an untyped configuration does not. See #236.
    const given: unknown = option;

    if (typeof given !== 'object' || given === null) {
      throw new Error(notAChatModel(this.prefix));
    }

    if (!('invoke' in option)) {
      const { model, ...fields } = option;

      try {
        return await initChatModel(model, fields);
      } catch (error) {
        throw new Error(modelNotBuilt(this.prefix, error), { cause: error });
      }
    }

    if (
      typeof option.invoke !== 'function' ||
      typeof option.bindTools !== 'function' ||
      typeof option._streamResponseChunks !== 'function'
    ) {
      throw new Error(notAChatModel(this.prefix));
    }

    // The same object, typed from the declarations `createAgent` reads.
    return option as unknown as ChatModel;
  }

  /**
   * Runs the agent to completion on one user message. Every failure is thrown
   * as an `AgentRunError`, the original error in its `cause`.
   *
   * @param input The user's message.
   * @param options With `output`, the schema the answer must match; with
   * `signal`, what aborts the run; with `recursionLimit`, its most steps; with
   * `context`, what its `@ToolContext()` parameters receive.
   * @returns The model's answer, the object `output` parses when given, the
   * tools it called and what the run cost.
   * @example
   * ```ts
   * const { output, tools } = await agent.run('What is 6 times 7?', {
   *   signal: AbortSignal.timeout(30_000),
   * });
   *
   * const { output: ticket } = await agent.run(email, {
   *   output: z.object({ category: z.enum(['billing', 'bug', 'other']) }),
   * });
   *
   * const { output: orders } = await agent.run('List my orders.', {
   *   context: { userId: user.id },
   * });
   * ```
   */
  run<S extends ZodType>(
    input: string,
    options: RunOptions & { output: S },
  ): Promise<CompletedRun<z.output<S>>>;
  run(
    input: string,
    options?: RunOptions & { output?: undefined },
  ): Promise<CompletedRun>;
  // Options typed `RunOptions`, whose schema is not known statically. See #280.
  run(input: string, options?: RunOptions): Promise<CompletedRun<unknown>>;
  async run(
    input: string,
    options?: RunOptions,
  ): Promise<CompletedRun<unknown>> {
    const startedAt = Date.now();
    const durationMs = () => Date.now() - startedAt;
    // The run's, the agent's, else its caller's, as LangChain hands it down.
    // See #324.
    const recursionLimit =
      options?.recursionLimit ??
      this.options.recursionLimit ??
      callerRecursionLimit() ??
      DEFAULT_RECURSION_LIMIT;
    const context = options?.context ?? undefined;
    // Its own, else its caller's, as LangChain hands it down. See #148.
    const hasContext = effectiveContext(context) !== undefined;
    const stopping = stoppingSignal(options?.signal);
    const graph = { started: false };

    try {
      // Read in the `try`, and `null` from untyped JavaScript taken as no
      // options, as LangChain takes a `null` config. See #291.
      const schema = options?.output;

      if (!isRecursionLimit(recursionLimit)) {
        throw new AgentRunError(
          invalidRecursionLimit(this.prefix, recursionLimit),
          this.agentName,
        );
      }

      const output = schema && new RunOutput(schema, this.agentName);
      const aside = new UsageAside();
      const { answer, messages } = await this.complete(
        input,
        output,
        aside,
        stopping,
        graph,
        { signal: options?.signal, recursionLimit, context },
      );
      const finished = {
        durationMs: durationMs(),
        ...summariseRun(messages, output?.toolName, aside.usage),
      };

      this.reporter.notify((observer) =>
        observer.onRunFinish?.({ agent: this.agentName, ...finished }),
      );

      return { status: 'completed', output: answer, ...finished };
    } catch (thrown) {
      const error = toRunError(thrown, {
        agent: this.agentName,
        prefix: this.prefix,
        signal: stopping,
        recursionLimit,
        validatesContext: this.options.contextSchema !== undefined,
        hasContext,
        started: graph.started,
      });

      this.reporter.notify((observer) =>
        observer.onRunError?.({
          agent: this.agentName,
          durationMs: durationMs(),
          error,
        }),
      );

      throw error;
    }
  }

  // Model failures, which only LangChain's callbacks see; tool calls are
  // reported by their wrapper and the tool middlewares. One handler per run:
  // a call cut short by a signal stopping the run is no failure. See #318.
  // It also records the graph's start, awaited so that no queued callback
  // delays it. See #369.
  private runHandler(
    signal: AbortSignal | undefined,
    graph: { started: boolean },
  ): BaseCallbackHandler {
    const handler = BaseCallbackHandler.fromMethods({
      handleChainStart: () => {
        graph.started = true;
      },
      handleLLMError: (error: unknown) => {
        if (signal?.aborted) {
          return;
        }

        this.reporter.notify((observer) =>
          observer.onModelError?.({ agent: this.agentName, error }),
        );
      },
    });

    handler.awaitHandlers = true;

    return asModelErrorHandler(handler);
  }

  private async complete(
    input: string,
    output: RunOutput | undefined,
    aside: UsageAside,
    stopping: AbortSignal | undefined,
    graph: { started: boolean },
    run: Pick<RunOptions, 'signal' | 'recursionLimit' | 'context'>,
  ): Promise<{ answer: unknown; messages: AgentState['messages'] }> {
    if (!this.#graph) {
      throw new AgentRunError(
        agentNotBootstrapped(this.prefix),
        this.agentName,
      );
    }

    const { signal, ...options } = run;
    // With both signals, stoppingSignal combines them. Clear LangGraph's
    // inherited signals only then, or it prefers the caller's alone. See #350.
    const combined = signal && signal !== stopping;
    const state: AgentState = await this.#graph.invoke(
      { messages: [{ role: 'user', content: input }] },
      {
        callbacks: runCallbacks([
          this.runHandler(stopping, graph),
          ...(this.options.callbacks ?? []),
        ]),
        configurable: {
          ...outputConfig(output),
          ...aside.config,
          ...(combined && { __pregel_abort_signals: undefined }),
        },
        ...options,
        signal: combined ? stopping : signal,
      },
    );
    const { messages } = state;

    const last = messages[messages.length - 1];

    if (!last || last.type !== 'ai') {
      throw new AgentRunError(
        modelNeverReplied(this.prefix, last?.type),
        this.agentName,
      );
    }

    if (output) {
      try {
        return { answer: output.read(state.structuredResponse), messages };
      } catch (thrown) {
        if (thrown instanceof AgentRunError) {
          throw thrown;
        }

        throw new AgentRunError(
          agentRunFailed(this.prefix, thrown),
          this.agentName,
          { cause: thrown },
        );
      }
    }

    // `text`, not `content`: block answers are an array.
    if (!last.text) {
      throw new AgentRunError(modelReplyEmpty(this.prefix), this.agentName);
    }

    return { answer: last.text, messages };
  }
}
