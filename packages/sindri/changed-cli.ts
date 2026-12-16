#!/usr/bin/env bun
import { parseArgs } from "node:util";

import { changedPlan, checkChanged } from "./changed.ts";
import { enterHeavySlot } from "./heavy.ts";

const { values } = parseArgs({ options: { turbo: { type: "boolean" } } });
const plan = changedPlan();
if (plan.full || plan.files.length)
    enterHeavySlot([process.execPath, ...process.argv.slice(1)]);
checkChanged({ units: values.turbo ? "turbo" : "root" }, plan);
