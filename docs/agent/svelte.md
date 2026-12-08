# SvelteKit application architecture

## State ownership

The [svelte-state check](checks/svelte-state.md) reviews this section.

### Match the owner to the lifetime

- Keep URL scope, initial server load and page composition in the route, because the route owns when they change. Keep disposable state such as focus or a local toggle in its component, because it can reset on remount.
- Create a page-scoped controller for a cohesive interaction that must survive remounts or coordinate async state, because a controller owned by a remounting child dies with it. Use layout context for state shared across routes, because a mutable server module can share it across requests.
- Derive reactive values with `$derived` and read them through the instance, because a reactive getter bypasses derived equality and destructuring reads a snapshot. Keep pure calculations in plain TypeScript so they can run outside Svelte.
- Inject remote operations into controllers and handle DOM, focus, navigation and toasts at the component edge, because interaction decisions should be exercisable without mounting the page.

### Keep one server snapshot

- Use the route's server load for initial route-critical data. Keep one-shot reads with their consumer and route independently refreshed remote queries through a resource owner, because competing route data, mount fetches and copied stores can disagree.
- Seed the resource from the route and send new load results and remote refreshes through the same reconciliation policy, because a slow response for old URL scope can overwrite a newer result. Deduplicate reads and guard stale results with a generation or equivalent.
- Keep dirty edits when replacing server data and reconcile optimistic changes with the authoritative response, because refresh can otherwise erase edits or leave a rejected change visible. Use a route reload for simple reads so they need no second refresh lifecycle.

### Keep one form owner

- Give field values, validation feedback and submission one owner and initialize it per record, because copies can submit stale values or clear a dirty draft. Share the client-safe input schema with the server, which still decides durable acceptance.
- Use a remote command for an ordinary mutation, a remote form when upload or form enhancement needs it, and a route action when the route owns a progressive form boundary, because competing submission paths can diverge. Named actions need `action="?/name"`, because an unqualified submission targets the default action.
