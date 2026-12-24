import { Effect } from "effect";
import { Client } from "pg";

import { assertTestTarget } from "../index.ts";

export default async function setup() {
    const target = Effect.runSync(
        assertTestTarget({
            nodeEnv: process.env.NODE_ENV,
            url: process.env.TEST_DATABASE_URL,
        }),
    );
    const testUrl = new URL(target.url);
    if (
        target.database !== "dusk_shared_test" ||
        (testUrl.hostname !== "localhost" && testUrl.hostname !== "127.0.0.1") ||
        testUrl.port !== "5432"
    )
        throw new Error(
            "Self-tests require dusk_shared_test on localhost:5432 or 127.0.0.1:5432",
        );

    const maintenance = new URL(target.url);
    maintenance.pathname = "/postgres";
    const admin = new Client({ connectionString: maintenance.href });
    await admin.connect();
    try {
        const { rows } = await admin.query(
            "SELECT 1 FROM pg_database WHERE datname = 'dusk_shared_test'",
        );
        if (!rows.length) await admin.query('CREATE DATABASE "dusk_shared_test"');
    } finally {
        await admin.end();
    }

    const template = new Client({ connectionString: target.url });
    await template.connect();
    try {
        await template.query(`
            CREATE TABLE IF NOT EXISTS public.items (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL);
            CREATE TABLE IF NOT EXISTS public.reference (id text PRIMARY KEY);
            TRUNCATE public.items, public.reference RESTART IDENTITY;
            INSERT INTO public.reference VALUES ('template-row');
        `);
    } finally {
        await template.end();
    }
}
