export type BrowserSessionCookie = {
    name: string;
    value: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    sameSite?: "Strict" | "Lax" | "None";
    expires?: number;
};

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept Better Auth cookie arrays/maps or an array of Set-Cookie strings. now is milliseconds. */
export function normalizeBetterAuthCookies(
    raw: unknown,
    baseURL: string,
    now = Date.now(),
): BrowserSessionCookie[] {
    const url = new URL(baseURL);
    if (!["http:", "https:"].includes(url.protocol))
        throw new Error("Cookie baseURL must be HTTP(S)");
    const entries = Array.isArray(raw)
        ? raw
        : record(raw)
          ? Object.values(raw)
          : [];
    if (!entries.length) throw new Error("Session minting returned no cookies");
    return entries.map((entry) => {
        let name: unknown, value: unknown, attributes: Record<string, unknown>;
        if (typeof entry === "string") {
            const [pair = "", ...parts] = entry.split(";");
            const index = pair.indexOf("=");
            if (index < 1) throw new Error("Invalid Set-Cookie pair");
            name = pair.slice(0, index).trim();
            value = pair.slice(index + 1).trim();
            attributes = {};
            for (const part of parts) {
                const index = part.indexOf("=");
                const key = (index < 0 ? part : part.slice(0, index))
                    .trim()
                    .toLowerCase()
                    .replaceAll("-", "");
                attributes[key] = index < 0 ? true : part.slice(index + 1).trim();
            }
        } else if (record(entry)) {
            name = entry.name ?? entry.key;
            value = entry.value;
            attributes = Object.fromEntries(
                Object.entries(
                    record(entry.attributes) ? entry.attributes : entry,
                ).map(([key, value]) => [
                    key.toLowerCase().replaceAll("-", ""),
                    value,
                ]),
            );
        } else throw new Error("Invalid cookie entry");
        if (
            typeof name !== "string" ||
            !name ||
            /[\s;=]/u.test(name) ||
            typeof value !== "string"
        )
            throw new Error("Invalid cookie name or value");
        const domain = attributes.domain ?? url.hostname;
        const path = attributes.path ?? "/";
        if (
            typeof domain !== "string" ||
            !domain ||
            typeof path !== "string" ||
            !path.startsWith("/")
        )
            throw new Error("Invalid cookie domain or path");
        const cookie: BrowserSessionCookie = {
            name,
            value,
            domain,
            path,
            httpOnly: attributes.httponly === true,
            secure: attributes.secure === true,
        };
        if (attributes.samesite !== undefined) {
            if (typeof attributes.samesite !== "string")
                throw new Error("Invalid SameSite");
            const sameSite: Record<string, BrowserSessionCookie["sameSite"]> = {
                strict: "Strict",
                lax: "Lax",
                none: "None",
            } as const;
            const selected = sameSite[attributes.samesite.toLowerCase()];
            if (!selected) throw new Error("Invalid SameSite");
            cookie.sameSite = selected;
        }
        if (attributes.maxage !== undefined) {
            const age =
                typeof attributes.maxage === "number"
                    ? attributes.maxage
                    : typeof attributes.maxage === "string" &&
                        /^-?\d+$/u.test(attributes.maxage)
                      ? Number(attributes.maxage)
                      : NaN;
            if (!Number.isSafeInteger(age)) throw new Error("Invalid Max-Age");
            cookie.expires = Math.max(0, Math.floor(now / 1000) + age);
        } else if (attributes.expires !== undefined) {
            const expires = attributes.expires;
            const seconds =
                typeof expires === "number"
                    ? expires
                    : expires instanceof Date
                      ? expires.getTime() / 1000
                      : typeof expires === "string"
                        ? Date.parse(expires) / 1000
                        : NaN;
            if (!Number.isFinite(seconds) || seconds < -1)
                throw new Error("Invalid cookie expiry");
            cookie.expires = Math.floor(seconds);
        }
        return cookie;
    });
}
