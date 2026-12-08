import {
    GetObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
} from "@aws-sdk/client-s3";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { expect, it } from "vitest";

import { normalizeBetterAuthCookies } from "./cookies.ts";
import { createStubControl, startHttpStub, startObjectStorage } from "./fakes.ts";
import { createFreshFetch, withFreshRequest } from "./request.ts";
import { createCookieJar, guardTestRoute } from "./sveltekit.ts";
import { totpCodeFromUri } from "./totp.ts";

it("returns scripted HTTP replies and records the request through the remote control", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const stub = yield* startHttpStub();
                const control = createStubControl(stub.url);
                yield* control.queue([
                    {
                        method: "POST",
                        path: "/events",
                        status: 201,
                        body: { accepted: true },
                    },
                ]);
                const response = yield* Effect.promise(() =>
                    fetch(`${stub.url}/events?batch=1`, {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: '{"id":"evt-1"}',
                    }),
                );
                expect(response.status).toBe(201);
                expect(yield* Effect.promise(() => response.json())).toEqual({
                    accepted: true,
                });
                const [recorded] = yield* control.requests();
                expect(recorded).toMatchObject({
                    method: "POST",
                    path: "/events?batch=1",
                    headers: { "content-type": "application/json" },
                });
                expect(new TextDecoder().decode(recorded?.body)).toBe(
                    '{"id":"evt-1"}',
                );
                const unscripted = yield* Effect.promise(() =>
                    fetch(`${stub.url}/events`, { method: "POST" }),
                );
                expect(unscripted.status).toBe(501);
                expect(yield* Effect.promise(() => unscripted.json())).toEqual({
                    error: "Unscripted POST /events",
                });
            }),
        ).pipe(Effect.provide(NodeServices.layer)),
    ));

it("accepts puts, gets and lists and reports missing objects to an S3 client", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const storage = yield* startObjectStorage();
                const client = yield* Effect.acquireRelease(
                    Effect.sync(
                        () =>
                            new S3Client({
                                endpoint: storage.url,
                                region: "us-east-1",
                                forcePathStyle: true,
                                credentials: {
                                    accessKeyId: "test",
                                    secretAccessKey: "test",
                                },
                            }),
                    ),
                    (client) => Effect.sync(() => client.destroy()),
                );
                const Bucket = "private";
                const Key = "notes/first file.txt";
                yield* Effect.promise(() =>
                    client.send(
                        new PutObjectCommand({ Bucket, Key, Body: "hello" }),
                    ),
                );
                const object = yield* Effect.promise(() =>
                    client.send(new GetObjectCommand({ Bucket, Key })),
                );
                expect(
                    yield* Effect.promise(async () =>
                        object.Body?.transformToString(),
                    ),
                ).toBe("hello");

                const listed = yield* Effect.promise(() =>
                    client.send(
                        new ListObjectsV2Command({ Bucket, Prefix: "notes/" }),
                    ),
                );
                expect(listed.Contents).toMatchObject([{ Key, Size: 5 }]);
                yield* Effect.promise(() =>
                    expect(
                        client.send(
                            new GetObjectCommand({ Bucket, Key: "missing" }),
                        ),
                    ).rejects.toMatchObject({
                        name: "NoSuchKey",
                        $metadata: { httpStatusCode: 404 },
                    }),
                );
            }),
        ),
    ));

it("isolates Playwright cookie jars and leaves native fetch redirects untouched", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const stub = yield* startHttpStub({
                    respond: ({ path, headers }) =>
                        Effect.succeed(
                            path === "/sign-in"
                                ? {
                                      status: 302,
                                      headers: {
                                          "set-cookie": "session=actor; Path=/",
                                          location: "/account",
                                      },
                                  }
                                : {
                                      status: 200,
                                      body: { cookie: headers.cookie ?? null },
                                  },
                        ),
                });
                const options = { baseURL: stub.url };
                yield* withFreshRequest(options, (client) =>
                    Effect.promise(async () => {
                        expect((await client.get("/sign-in")).status()).toBe(302);
                        expect(
                            await (await client.get("/account")).json(),
                        ).toEqual({
                            cookie: "session=actor",
                        });
                    }),
                );
                yield* withFreshRequest(options, (client) =>
                    Effect.promise(async () => {
                        expect(
                            await (await client.get("/account")).json(),
                        ).toEqual({
                            cookie: null,
                        });
                    }),
                );

                const fetch = createFreshFetch(options);
                const redirect = yield* fetch("/sign-in");
                expect(redirect.status).toBe(302);
                expect(redirect.headers.get("location")).toBe("/account");
                const account = yield* fetch("/account");
                expect(yield* Effect.promise(() => account.json())).toEqual({
                    cookie: null,
                });

                yield* Effect.flip(fetch("http://actor:secret@127.0.0.1/")).pipe(
                    Effect.tap((failure) =>
                        Effect.sync(() =>
                            expect(failure.message).toMatch(
                                /must not contain credentials/,
                            ),
                        ),
                    ),
                );
            }),
        ).pipe(Effect.provide(NodeServices.layer)),
    ));

it("opens a test route only in test mode with the matching secret on loopback", async () => {
    const event = {
        request: new Request("http://app.test/_test", {
            headers: { "x-test-secret": "test-key" },
        }),
        getClientAddress: () => "127.0.0.1",
    };
    await expect(
        Effect.runPromise(
            guardTestRoute(event, { testMode: true, secret: "test-key" }),
        ),
    ).resolves.toBeUndefined();
    await expect(
        Effect.runPromise(
            guardTestRoute(event, { testMode: false, secret: "test-key" }),
        ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
        Effect.runPromise(
            guardTestRoute(
                { ...event, getClientAddress: () => "192.0.2.1" },
                { testMode: true, secret: "test-key" },
            ),
        ),
    ).rejects.toMatchObject({ status: 404 });
});

it("serializes request cookies with SvelteKit defaults", () => {
    const cookies = createCookieJar({ existing: "old" });
    cookies.set("session", "token", { path: "/test" });
    cookies.delete("existing", { path: "/" });
    expect(cookies.getAll()).toEqual([{ name: "session", value: "token" }]);
    expect(cookies.serialize("session", "token", { path: "/test" })).toBe(
        "session=token; Path=/test; HttpOnly; Secure; SameSite=Lax",
    );
});

it("normalizes Better Auth cookies and refuses malformed attributes", () => {
    expect(
        normalizeBetterAuthCookies(
            [
                "session=token=tail; Path=/private; HttpOnly; Secure; SameSite=None; Max-Age=60",
                {
                    name: "other",
                    value: "x",
                    attributes: {
                        domain: ".example.test",
                        expires: new Date("2030-01-01T00:00:00Z"),
                        sameSite: "strict",
                    },
                },
            ],
            "https://app.example.test",
            1_000,
        ),
    ).toEqual([
        {
            name: "session",
            value: "token=tail",
            domain: "app.example.test",
            path: "/private",
            httpOnly: true,
            secure: true,
            sameSite: "None",
            expires: 61,
        },
        {
            name: "other",
            value: "x",
            domain: ".example.test",
            path: "/",
            httpOnly: false,
            secure: false,
            sameSite: "Strict",
            expires: 1893456000,
        },
    ]);
    expect(() =>
        normalizeBetterAuthCookies(
            ["session=x; SameSite=wrong"],
            "https://app.example.test",
        ),
    ).toThrow();
});

it("matches the RFC 6238 code and rejects invalid OTP URIs", async () => {
    const uri =
        "otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8";
    await expect(
        Effect.runPromise(totpCodeFromUri(uri, { now: 59000 })),
    ).resolves.toBe("94287082");
    await expect(
        Effect.runPromise(
            totpCodeFromUri("otpauth://totp/Test?secret=!!", { now: 59000 }),
        ),
    ).rejects.toMatchObject({ _tag: "TotpError" });
});
