import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isBrowserTestFile } from "./shared.ts";
import { getPropertyName, isIdentifier, unwrapExpression } from "./utils.ts";

const GLOBAL_OBJECTS = new Set(["globalThis", "self", "window"]);
const TIMER_FUNCTIONS = new Set(["setInterval", "setTimeout"]);
const TRANSITION_EVENTS = new Set(["animationend", "transitionend"]);
const MOCK_FACTORIES = new Set(["fn", "spyOn", "stubGlobal"]);
const MOCK_IMPLEMENTATIONS = new Set([
    "mockImplementation",
    "mockImplementationOnce",
]);
const USE_FAKE_TIMERS = new Set(["useFakeTimers"]);
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

const MESSAGE =
    "Await the UI with expect.element or vi.waitFor. For timers, use fakeTimers() without toFake and advance the clock.";

/** Name of a bare global (`requestAnimationFrame`) or one read off `window`/`globalThis`/`self`. */
const globalName = (node: unknown): Option.Option<string> => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression)) return Option.none();
    if (expression.value.type === "Identifier")
        return Option.some(expression.value.name);
    if (expression.value.type !== "MemberExpression") return Option.none();
    const object = unwrapExpression(expression.value.object);
    if (Option.isNone(object) || object.value.type !== "Identifier")
        return Option.none();
    if (!GLOBAL_OBJECTS.has(object.value.name)) return Option.none();
    return getPropertyName(expression.value.property);
};

const isViCall = (callee: unknown, names: ReadonlySet<string>): boolean => {
    const expression = unwrapExpression(callee);
    if (Option.isNone(expression) || expression.value.type !== "MemberExpression")
        return false;
    const property = getPropertyName(expression.value.property);
    return (
        isIdentifier(unwrapExpression(expression.value.object), "vi") &&
        Option.isSome(property) &&
        names.has(property.value)
    );
};

const isMockingCall = (node: ESTree.CallExpression): boolean => {
    if (isViCall(node.callee, MOCK_FACTORIES)) return true;
    const callee = unwrapExpression(node.callee);
    if (isIdentifier(callee, "stubGlobal")) return true;
    if (Option.isNone(callee) || callee.value.type !== "MemberExpression")
        return false;
    const property = getPropertyName(callee.value.property);
    return Option.isSome(property) && MOCK_IMPLEMENTATIONS.has(property.value);
};

const EXECUTOR_WAITS = new Set([
    "requestAnimationFrame",
    "setTimeout",
    "setInterval",
]);

const isPromiseConstructor = (
    node: ESTree.Node | null | undefined,
): node is ESTree.NewExpression =>
    node?.type === "NewExpression" &&
    isIdentifier(unwrapExpression(node.callee), "Promise");

// A fake can dispatch a frame without asking the renderer for permission to finish the test.
const isInsideMock = (node: ESTree.Node): boolean => {
    let child: ESTree.Node = node;
    let current = node.parent;
    while (current) {
        if (
            current.type === "CallExpression" &&
            current.callee !== child &&
            isMockingCall(current)
        ) {
            return true;
        }
        child = current;
        current = current.parent;
    }
    return false;
};

const isInsidePromiseExecutor = (node: ESTree.Node): boolean => {
    let current = node.parent;
    while (current) {
        if (
            FUNCTIONS.has(current.type) &&
            isPromiseConstructor(current.parent) &&
            current.parent.arguments[0] === current
        ) {
            return true;
        }
        current = current.parent;
    }
    return false;
};

const hasToFakeOption = (argument: unknown): boolean => {
    const expression = unwrapExpression(argument);
    if (Option.isNone(expression) || expression.value.type !== "ObjectExpression")
        return false;
    return expression.value.properties.some((property) => {
        if (property.type !== "Property") return false;
        const key = getPropertyName(property.key);
        return Option.isSome(key) && key.value === "toFake";
    });
};

const isTransitionEventListener = (node: ESTree.CallExpression): boolean => {
    const callee = unwrapExpression(node.callee);
    if (Option.isNone(callee) || callee.value.type !== "MemberExpression")
        return false;
    const method = getPropertyName(callee.value.property);
    if (Option.isNone(method) || method.value !== "addEventListener")
        return false;
    const eventName = unwrapExpression(node.arguments[0]);
    return (
        Option.isSome(eventName) &&
        eventName.value.type === "Literal" &&
        typeof eventName.value.value === "string" &&
        TRANSITION_EVENTS.has(eventName.value.value)
    );
};

const isFrameOrTimerWait = (node: ESTree.CallExpression): boolean => {
    const name = globalName(node.callee);
    if (Option.isNone(name)) return false;
    if (name.value === "requestAnimationFrame") return !isInsideMock(node);
    if (TIMER_FUNCTIONS.has(name.value)) return isInsidePromiseExecutor(node);
    if (name.value === "fakeTimers") return hasToFakeOption(node.arguments[0]);
    return false;
};

export default defineRule({
    meta: {
        type: "problem",
        docs: {
            description:
                "Disallow waiting on animation frames, transitions, or real timers in browser tests, and partial fake-timer sets.",
        },
    },
    create(context) {
        if (!isBrowserTestFile(context.filename)) return {};

        return {
            NewExpression(node) {
                if (!isPromiseConstructor(node) || isInsideMock(node)) return;
                const executor = node.arguments[0];
                const name = globalName(executor);
                if (
                    executor &&
                    Option.isSome(name) &&
                    EXECUTOR_WAITS.has(name.value)
                ) {
                    context.report({ node: executor, message: MESSAGE });
                }
            },
            CallExpression(node) {
                if (
                    isFrameOrTimerWait(node) ||
                    isViCall(node.callee, USE_FAKE_TIMERS) ||
                    isTransitionEventListener(node)
                ) {
                    context.report({ node: node.callee, message: MESSAGE });
                }
            },
        };
    },
});
