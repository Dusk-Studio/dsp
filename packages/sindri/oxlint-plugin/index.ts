import { definePlugin } from "@oxlint/plugins";

import rule9 from "./rules/no-dom-test-environment.ts";
import rule2 from "./rules/no-global-process-runtime.ts";
import rule3 from "./rules/no-manual-effect-runtime-in-tests.ts";
import rule6 from "./rules/no-polling-loop-in-tests.ts";
import rule11 from "./rules/no-raw-insert-outside-persistence-tests.ts";
import rule5 from "./rules/no-real-time-wait-in-tests.ts";
import rule8 from "./rules/no-test-in-loop.ts";
import rule7 from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import rule13 from "./rules/no-type-assertion.ts";
import rule12 from "./rules/no-vi-mock-own-module.ts";
import rule4 from "./rules/no-wall-clock-in-tests.ts";
import rule1 from "./rules/prefer-catch-tags.ts";
import rule0 from "./rules/prefer-effect-fn.ts";
import rule10 from "./rules/require-suppression-reason.ts";

export default definePlugin({
    meta: { name: "dusk" },
    rules: {
        "prefer-effect-fn": rule0,
        "prefer-catch-tags": rule1,
        "no-global-process-runtime": rule2,
        "no-manual-effect-runtime-in-tests": rule3,
        "no-wall-clock-in-tests": rule4,
        "no-real-time-wait-in-tests": rule5,
        "no-polling-loop-in-tests": rule6,
        "no-test-timeout-or-unreasoned-skip": rule7,
        "no-test-in-loop": rule8,
        "no-dom-test-environment": rule9,
        "require-suppression-reason": rule10,
        "no-raw-insert-outside-persistence-tests": rule11,
        "no-vi-mock-own-module": rule12,
        "no-type-assertion": rule13,
    },
});
