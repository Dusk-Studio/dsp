import * as NodeServices from "@effect/platform-node/NodeServices";
import {
    test as base,
    type Browser,
    type BrowserContext,
    type BrowserContextOptions,
    type Locator,
    type Page,
    type TestInfo,
    type TestStepInfo,
} from "@playwright/test";
import { Cause, Context, Data, Effect, Exit, Scope } from "effect";

import {
    journeyMetadataName,
    journeyMetadataType,
    journeyStepActor,
    type JourneyMetadata,
} from "./journey-report.ts";
import { recording } from "./report-run.ts";

export { expect } from "@playwright/test";

const slowMoMs = 250;
const stepHoldMs = 750;

export class PlaywrightError extends Data.TaggedError("PlaywrightError")<{
    cause: unknown;
    message: string;
}> {
    static from(cause: unknown) {
        return new PlaywrightError({
            cause,
            message: cause instanceof Error ? cause.message : String(cause),
        });
    }
}

export function playwright<A>(run: (signal: AbortSignal) => Promise<A>) {
    return Effect.tryPromise({
        try: run,
        catch: (cause) => PlaywrightError.from(cause),
    });
}

export class JourneyActorError extends Data.TaggedError("JourneyActorError")<{
    message: string;
}> {}

function runnerError<E>(cause: Cause.Cause<E>): unknown {
    const error = Cause.squash(cause);
    return error instanceof PlaywrightError ? error.cause : error;
}

type StepBody<A, E, R> = (info: TestStepInfo) => Effect.Effect<A, E, R>;

export type JourneyActor = ReturnType<typeof actions> & {
    readonly page: Page;
    newPage(
        name: string,
    ): Effect.Effect<JourneyActor, JourneyActorError | PlaywrightError, Journey>;
    adoptPage(
        name: string,
        page: Page,
    ): Effect.Effect<JourneyActor, JourneyActorError | PlaywrightError, Journey>;
    step<A, E, R>(
        title: string,
        body: StepBody<A, E, R>,
    ): Effect.Effect<A, E | PlaywrightError | JourneyActorError, R | Journey>;
};

type Actor = { name: string; startedAt: string; api: JourneyActor };
type JourneyState = {
    browser: Browser;
    info: TestInfo;
    options: BrowserContextOptions;
    actionTimeout: number;
    navigationTimeout: number;
    contextCreated: (context: BrowserContext) => void;
    contexts: BrowserContext[];
    pages: WeakMap<Page, string>;
    registered: WeakSet<Page>;
    actors: Map<string, Promise<Actor>>;
    trace?: BrowserContext;
    runnerTrace: boolean;
};

export class Journey extends Context.Service<Journey, JourneyState>()(
    "@dusk/test-reporters/Journey",
) {}
const CurrentActor = Context.Reference<string | undefined>(
    "@dusk/test-reporters/CurrentActor",
    {
        defaultValue: () => undefined,
    },
);

export type JourneyExecutor = <A, E>(
    program: Effect.Effect<
        A,
        E,
        Journey | Scope.Scope | NodeServices.NodeServices
    >,
) => Promise<A>;

export class JourneyActorTargetError extends Data.TaggedError(
    "JourneyActorTargetError",
)<{
    message: string;
}> {}

function actions(page: Page) {
    function fromActor<A>(
        target: Page | Locator,
        run: (signal: AbortSignal) => Promise<A>,
    ) {
        return Effect.suspend(
            (): Effect.Effect<A, PlaywrightError | JourneyActorTargetError> =>
                ("page" in target ? target.page() : target) === page
                    ? playwright(run)
                    : Effect.fail(
                          new JourneyActorTargetError({
                              message: "Target belongs to another actor's page",
                          }),
                      ),
        );
    }

    function pointer<Options extends { signal?: AbortSignal }>(
        run: (locator: Locator, options: Options) => Promise<void>,
    ) {
        return (locator: Locator, options?: Options) =>
            fromActor(locator, (signal) =>
                run(locator, { signal, ...options } as Options),
            );
    }

    return {
        goto: (url: string, options?: Parameters<Page["goto"]>[1]) =>
            playwright((signal) => page.goto(url, { signal, ...options })),
        goBack: (options?: Parameters<Page["goBack"]>[0]) =>
            playwright((signal) => page.goBack({ signal, ...options })),
        goForward: (options?: Parameters<Page["goForward"]>[0]) =>
            playwright((signal) => page.goForward({ signal, ...options })),
        reload: (options?: Parameters<Page["reload"]>[0]) =>
            playwright((signal) => page.reload({ signal, ...options })),
        setContent: (html: string, options?: Parameters<Page["setContent"]>[1]) =>
            playwright((signal) => page.setContent(html, { signal, ...options })),
        waitForURL: (
            url: Parameters<Page["waitForURL"]>[0],
            options?: Parameters<Page["waitForURL"]>[1],
        ) => playwright((signal) => page.waitForURL(url, { signal, ...options })),
        click: pointer<NonNullable<Parameters<Locator["click"]>[0]>>(
            (locator, options) => locator.click(options),
        ),
        dblclick: pointer<NonNullable<Parameters<Locator["dblclick"]>[0]>>(
            (locator, options) => locator.dblclick(options),
        ),
        tap: pointer<NonNullable<Parameters<Locator["tap"]>[0]>>(
            (locator, options) => locator.tap(options),
        ),
        hover: pointer<NonNullable<Parameters<Locator["hover"]>[0]>>(
            (locator, options) => locator.hover(options),
        ),
        check: pointer<NonNullable<Parameters<Locator["check"]>[0]>>(
            (locator, options) => locator.check(options),
        ),
        uncheck: pointer<NonNullable<Parameters<Locator["uncheck"]>[0]>>(
            (locator, options) => locator.uncheck(options),
        ),
        focus: pointer<NonNullable<Parameters<Locator["focus"]>[0]>>(
            (locator, options) => locator.focus(options),
        ),
        scrollIntoViewIfNeeded: pointer<
            NonNullable<Parameters<Locator["scrollIntoViewIfNeeded"]>[0]>
        >((locator, options) => locator.scrollIntoViewIfNeeded(options)),
        fill: (
            locator: Locator,
            value: string,
            options?: Parameters<Locator["fill"]>[1],
        ) =>
            fromActor(locator, (signal) =>
                locator.fill(value, { signal, ...options }),
            ),
        press: (
            locator: Locator,
            key: string,
            options?: Parameters<Locator["press"]>[1],
        ) =>
            fromActor(locator, (signal) =>
                locator.press(key, { signal, ...options }),
            ),
        pressSequentially: (
            locator: Locator,
            value: string,
            options?: Parameters<Locator["pressSequentially"]>[1],
        ) =>
            fromActor(locator, (signal) =>
                locator.pressSequentially(value, { signal, ...options }),
            ),
        setChecked: (
            locator: Locator,
            checked: boolean,
            options?: Parameters<Locator["setChecked"]>[1],
        ) =>
            fromActor(locator, (signal) =>
                locator.setChecked(checked, { signal, ...options }),
            ),
        selectOption: (
            locator: Locator,
            values: Parameters<Locator["selectOption"]>[0],
            options?: Parameters<Locator["selectOption"]>[1],
        ) =>
            fromActor(locator, (signal) =>
                locator.selectOption(values, { signal, ...options }),
            ),
        setInputFiles: (
            locator: Locator,
            files: Parameters<Locator["setInputFiles"]>[0],
            options?: Parameters<Locator["setInputFiles"]>[1],
        ) =>
            fromActor(locator, (signal) =>
                locator.setInputFiles(files, { signal, ...options }),
            ),
        dragTo: (
            source: Locator,
            target: Locator,
            options?: Parameters<Locator["dragTo"]>[1],
        ) =>
            fromActor(target, () => Promise.resolve()).pipe(
                Effect.andThen(
                    fromActor(source, (signal) =>
                        source.dragTo(target, { signal, ...options }),
                    ),
                ),
            ),
        screenshot: (
            options?: Parameters<Page["screenshot"]>[0],
            target: Page | Locator = page,
        ) =>
            fromActor(target, (signal) =>
                target.screenshot({ signal, ...options }),
            ),
    };
}

function actorStep<A, E, R>(
    actor: string,
    title: string,
    body: StepBody<A, E, R>,
) {
    return Effect.gen(function* () {
        if (!title.trim())
            return yield* new JourneyActorError({
                message: "Journey step title is empty",
            });
        const context = yield* Effect.context<R>();
        let failure: Cause.Cause<E> | undefined;
        return yield* playwright((signal) =>
            base.step(title, async (info) => {
                info.annotations.push({
                    type: journeyStepActor,
                    description: actor,
                });
                const result = await Effect.runPromiseExitWith(context)(
                    Effect.suspend(() => body(info)).pipe(
                        Effect.provideService(CurrentActor, actor),
                        Effect.ensuring(
                            Effect.interruptible(pauseForRecording()),
                        ),
                    ),
                    { signal },
                );
                if (Exit.isFailure(result)) {
                    failure = result.cause;
                    throw runnerError(result.cause);
                }
                return result.value;
            }),
        ).pipe(
            Effect.catch(
                (error): Effect.Effect<never, E | PlaywrightError> =>
                    failure ? Effect.failCause(failure) : Effect.fail(error),
            ),
        );
    });
}

function inAttempt(journey: JourneyState) {
    return Journey.use((current) =>
        current === journey
            ? Effect.void
            : Effect.fail(
                  new JourneyActorError({
                      message: "Actor belongs to another test attempt",
                  }),
              ),
    );
}

function registerActor(
    journey: JourneyState,
    name: string,
    reuse: boolean,
    open: () => Promise<Actor>,
): Effect.Effect<JourneyActor, JourneyActorError | PlaywrightError> {
    return Effect.gen(function* () {
        if (!name.trim())
            return yield* new JourneyActorError({
                message: "Actor name is empty",
            });
        const existing = journey.actors.get(name);
        if (existing && !reuse)
            return yield* new JourneyActorError({
                message: `Actor ${JSON.stringify(name)} already exists`,
            });
        return yield* Effect.tryPromise({
            try: async () => {
                const item = existing ?? open();
                journey.actors.set(name, item);
                return (await item).api;
            },
            catch: (cause) =>
                cause instanceof JourneyActorError
                    ? cause
                    : PlaywrightError.from(cause),
        });
    });
}

function registerPage(
    journey: JourneyState,
    context: BrowserContext,
    name: string,
    page: Page,
): Actor {
    const startedAt = journey.pages.get(page);
    if (
        !startedAt ||
        page.context() !== context ||
        page.isClosed() ||
        journey.registered.has(page)
    )
        throw new JourneyActorError({
            message:
                "Actor page must be open, unregistered and in the same context",
        });
    journey.registered.add(page);
    return {
        name,
        startedAt,
        api: {
            page,
            ...actions(page),
            newPage: (child) =>
                inAttempt(journey).pipe(
                    Effect.andThen(
                        registerActor(journey, child, false, async () =>
                            registerPage(
                                journey,
                                context,
                                child,
                                await context.newPage(),
                            ),
                        ),
                    ),
                ),
            adoptPage: (child, page) =>
                inAttempt(journey).pipe(
                    Effect.andThen(
                        registerActor(journey, child, false, async () =>
                            registerPage(journey, context, child, page),
                        ),
                    ),
                ),
            step: (title, body) =>
                inAttempt(journey).pipe(
                    Effect.andThen(actorStep(name, title, body)),
                ),
        },
    };
}

async function openActor(journey: JourneyState, name: string) {
    const { recordVideo: _video, ...options } = journey.options;
    const context = await journey.browser.newContext({
        ...options,
        ...(recording()
            ? { recordVideo: { dir: journey.info.outputPath("actor-videos") } }
            : {}),
    });
    journey.contexts.push(context);
    journey.contextCreated(context);
    context.setDefaultTimeout(journey.actionTimeout);
    context.setDefaultNavigationTimeout(journey.navigationTimeout);
    context.on("page", (page) =>
        journey.pages.set(page, new Date().toISOString()),
    );
    if (journey.contexts.length === 1 && !journey.runnerTrace) {
        await context.tracing.start({
            screenshots: true,
            snapshots: true,
            sources: true,
        });
        journey.trace = context;
    }
    return registerPage(journey, context, name, await context.newPage());
}

export function actor(name: string) {
    return Journey.use((journey) =>
        registerActor(journey, name, true, () => openActor(journey, name)),
    );
}

export function step<A, E, R>(title: string, body: StepBody<A, E, R>) {
    return Effect.gen(function* () {
        const journey = yield* Journey;
        const current = yield* CurrentActor;
        const name =
            current ??
            (journey.actors.size === 1
                ? journey.actors.keys().next().value
                : undefined);
        if (!name)
            return yield* new JourneyActorError({
                message:
                    "Use actor.step() when a journey needs an explicit actor",
            });
        return yield* actorStep(name, title, body);
    });
}

export function pauseForRecording() {
    return recording() ? Effect.sleep(stepHoldMs) : Effect.void;
}

async function finishJourney(journey: JourneyState) {
    const { info } = journey;
    const failed =
        info.status !== info.expectedStatus &&
        info.status !== "skipped" &&
        info.status !== "interrupted";
    const actors = (await Promise.allSettled(journey.actors.values())).flatMap(
        (actor) => (actor.status === "fulfilled" ? [actor.value] : []),
    );
    const metadata: JourneyMetadata = {
        actors: actors.map(({ name }) => name),
        media: {},
    };
    const errors: unknown[] = [];
    async function capture(run: () => Promise<unknown>) {
        try {
            await run();
        } catch (error) {
            errors.push(error);
        }
    }

    if (failed) {
        await Promise.all(
            actors.map(({ api, name }, index) =>
                capture(async () => {
                    if (api.page.isClosed()) return;
                    const key = `dusk-screenshot-${index}`;
                    await info.attach(key, {
                        body: await api.page.screenshot({ timeout: 5000 }),
                        contentType: "image/png",
                    });
                    metadata.media[key] = { kind: "screenshot", actor: name };
                }),
            ),
        );
    }
    if (journey.trace) {
        const { tracing } = journey.trace;
        await capture(async () => {
            if (!failed) return tracing.stop();
            const path = info.outputPath("dusk-trace.zip");
            await tracing.stop({ path });
            await info.attach("trace", { path, contentType: "application/zip" });
        });
    }
    await Promise.all(
        journey.contexts.map((context) => capture(() => context.close())),
    );
    if (recording()) {
        await Promise.all(
            actors.map(({ api, name, startedAt }, index) =>
                capture(async () => {
                    const video = api.page.video();
                    if (!video)
                        throw new Error(
                            `Playwright did not record actor ${name}`,
                        );
                    const key = `dusk-clip-${index}`;
                    const path = info.outputPath(`${key}.webm`);
                    await video.saveAs(path);
                    await info.attach(key, { path, contentType: "video/webm" });
                    metadata.media[key] = {
                        kind: "clip",
                        actor: name,
                        startedAt,
                    };
                }),
            ),
        );
    }
    if (actors.length)
        await info.attach(journeyMetadataName, {
            body: JSON.stringify(metadata),
            contentType: journeyMetadataType,
        });
    if (errors.length)
        throw new AggregateError(errors, "Could not finish journey capture");
}

export const test = base.extend<{
    journey: JourneyExecutor;
    journeyContextCreated: (context: BrowserContext) => void;
}>({
    // Playwright requires fixture dependencies to use object destructuring.
    // eslint-disable-next-line no-empty-pattern
    journeyContextCreated: async ({}, use) => {
        await use(() => {});
    },
    launchOptions: [
        async ({ launchOptions }, use) => {
            await use(
                recording()
                    ? { ...launchOptions, slowMo: slowMoMs }
                    : launchOptions,
            );
        },
        { scope: "worker" },
    ],
    // Only named actor contexts record video.
    video: ["off", { scope: "worker" }],
    journey: async (
        {
            browser,
            journeyContextCreated,
            actionTimeout,
            navigationTimeout,
            trace,
            contextOptions,
            acceptDownloads,
            baseURL,
            bypassCSP,
            clientCertificates,
            colorScheme,
            contrast,
            deviceScaleFactor,
            extraHTTPHeaders,
            forcedColors,
            geolocation,
            hasTouch,
            httpCredentials,
            ignoreHTTPSErrors,
            isMobile,
            javaScriptEnabled,
            locale,
            offline,
            permissions,
            proxy,
            reducedMotion,
            screen,
            serviceWorkers,
            storageState,
            timezoneId,
            userAgent,
            viewport,
        },
        use,
        info,
    ) => {
        const mode = typeof trace === "string" ? trace : trace.mode;
        const runnerTrace =
            mode === "on" ||
            mode === "retain-on-failure" ||
            mode === "retain-on-failure-and-retries" ||
            (mode === "retain-on-first-failure" && info.retry === 0) ||
            (mode === "on-first-retry" && info.retry === 1) ||
            (mode === "on-all-retries" && info.retry > 0);
        const journey: JourneyState = {
            browser,
            info,
            actionTimeout,
            navigationTimeout,
            runnerTrace,
            contextCreated: journeyContextCreated,
            actors: new Map(),
            contexts: [],
            pages: new WeakMap(),
            registered: new WeakSet(),
            options: {
                ...contextOptions,
                ...Object.fromEntries(
                    Object.entries({
                        acceptDownloads,
                        baseURL,
                        bypassCSP,
                        clientCertificates,
                        colorScheme,
                        contrast,
                        deviceScaleFactor,
                        extraHTTPHeaders,
                        forcedColors,
                        geolocation,
                        hasTouch,
                        httpCredentials,
                        ignoreHTTPSErrors,
                        isMobile,
                        javaScriptEnabled,
                        locale,
                        offline,
                        permissions,
                        proxy,
                        reducedMotion,
                        screen,
                        serviceWorkers,
                        storageState,
                        timezoneId,
                        userAgent,
                        viewport,
                    }).filter(([, value]) => value !== undefined),
                ),
            },
        };
        const scope = Scope.makeUnsafe();
        const controller = new AbortController();
        const pending = new Set<Promise<unknown>>();
        let lastExit: Exit.Exit<unknown, unknown> = Exit.void;
        const execute: JourneyExecutor = (program) => {
            const promise = Effect.runPromiseExit(
                program.pipe(
                    Effect.provideService(Journey, journey),
                    Effect.provideService(Scope.Scope, scope),
                    Effect.provide(NodeServices.layer),
                ),
                { signal: controller.signal },
            )
                .then((result) => {
                    if (Exit.isFailure(result)) {
                        lastExit = result;
                        throw runnerError(result.cause);
                    }
                    return result.value;
                })
                .finally(() => pending.delete(promise));
            pending.add(promise);
            return promise;
        };
        try {
            await use(execute);
        } finally {
            controller.abort();
            await Promise.allSettled(pending);
            try {
                await finishJourney(journey);
            } finally {
                await Effect.runPromise(Scope.close(scope, lastExit));
            }
        }
    },
});
