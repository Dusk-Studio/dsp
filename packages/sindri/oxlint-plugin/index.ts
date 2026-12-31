import { definePlugin } from "@oxlint/plugins";

import noDomTestEnvironment from "./rules/no-dom-test-environment.ts";
import noFrameWaitsInBrowserTests from "./rules/no-frame-waits-in-browser-tests.ts";
import noGlobalProcessRuntime from "./rules/no-global-process-runtime.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noLowValueComments from "./rules/no-low-value-comments.ts";
import noManualEffectRuntimeInTests from "./rules/no-manual-effect-runtime-in-tests.ts";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.ts";
import noRawInsertOutsidePersistenceTests from "./rules/no-raw-insert-outside-persistence-tests.ts";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.ts";
import noTestInLoop from "./rules/no-test-in-loop.ts";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import noTypeAssertion from "./rules/no-type-assertion.ts";
import noViMockOwnModule from "./rules/no-vi-mock-own-module.ts";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.ts";
import preferCatchTags from "./rules/prefer-catch-tags.ts";
import preferEffectFn from "./rules/prefer-effect-fn.ts";
import requireDisposableRender from "./rules/require-disposable-render.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";

export default definePlugin({
    meta: { name: "dusk" },
    rules: {
        "no-dom-test-environment": noDomTestEnvironment,
        "no-frame-waits-in-browser-tests": noFrameWaitsInBrowserTests,
        "no-global-process-runtime": noGlobalProcessRuntime,
        "no-inline-schema-compile": noInlineSchemaCompile,
        "no-low-value-comments": noLowValueComments,
        "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
        "no-polling-loop-in-tests": noPollingLoopInTests,
        "no-raw-insert-outside-persistence-tests":
            noRawInsertOutsidePersistenceTests,
        "no-real-time-wait-in-tests": noRealTimeWaitInTests,
        "no-test-in-loop": noTestInLoop,
        "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
        "no-type-assertion": noTypeAssertion,
        "no-vi-mock-own-module": noViMockOwnModule,
        "no-wall-clock-in-tests": noWallClockInTests,
        "prefer-catch-tags": preferCatchTags,
        "prefer-effect-fn": preferEffectFn,
        "require-disposable-render": requireDisposableRender,
        "require-suppression-reason": requireSuppressionReason,
    },
});
