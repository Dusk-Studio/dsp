import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-frame-waits-in-browser-tests";
const browser = "Widget.browser.test.tsx";

describe(rule, () => {
    it("checks Svelte browser specs", () =>
        expectLint(
            rule,
            "vi.useFakeTimers()",
            true,
            [],
            "Widget.browser.spec.svelte.ts",
        ));
    it.each([
        "requestAnimationFrame(done)",
        "window.requestAnimationFrame(done)",
        "await new Promise(globalThis.requestAnimationFrame)",
        "await new Promise(setTimeout)",
        "await new Promise(resolve => setTimeout(resolve, 10))",
        "await new Promise(function(resolve) { self.setInterval(resolve, 10) })",
        'panel.addEventListener("animationend", done)',
        'panel.addEventListener("transitionend", done)',
        "vi.useFakeTimers()",
        'fakeTimers({ toFake: ["setTimeout"] })',
    ])("rejects %s as evidence that the UI is ready", (source) =>
        expectLint(rule, source, true, [], browser),
    );

    it("allows retrying assertions and a clock with all its parts", () =>
        expectLint(
            rule,
            `
            using timers = fakeTimers();
            vi.advanceTimersByTime(200);
            await expect.element(page.getByRole("button")).toBeVisible();
            panel.addEventListener("click", done);
            setTimeout(cleanup, 10);
        `,
            false,
            [],
            browser,
        ));

    it("allows frame implementations inside test doubles", () =>
        expectLint(
            rule,
            `
            vi.fn(() => new Promise(requestAnimationFrame));
            vi.spyOn(window, "paint").mockImplementation(cb => requestAnimationFrame(cb));
            stubGlobal("paint", cb => window.requestAnimationFrame(cb));
        `,
            false,
            [],
            browser,
        ));

    it("leaves unit tests to their own clocks", () =>
        expectLint(
            rule,
            "vi.useFakeTimers(); await new Promise(requestAnimationFrame);",
            false,
        ));
});
