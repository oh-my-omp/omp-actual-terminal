import { readFileSync } from "node:fs";

export const TOPIC_INDEX_HEADER = "Topics — read the one a call needs before making it:";

type Documentation = { readonly description: string; docTopics(): Readonly<Record<string, string>> };

interface Topic {
	readonly name: string;
	readonly when: string;
	readonly body: () => string;
}

function file(name: string): () => string {
	return () => readFileSync(new URL(`./topics/${name}`, import.meta.url), "utf8");
}

function documented(tool: string, body: string, topics: readonly Topic[]): Documentation {
	const index = topics.map((topic) => `- \`help://${tool}/${topic.name}\` — ${topic.when}`).join("\n");
	return {
		description: `${body}\n\n${TOPIC_INDEX_HEADER}\n${index}`,
		docTopics: () => {
			const bodies: Record<string, string> = {};
			for (const topic of topics) Object.defineProperty(bodies, topic.name, { get: topic.body, enumerable: true });
			return bodies;
		},
	};
}

export function bashDocumentation(ompBash: () => string): Documentation {
	return documented("bash", "Run a shell command; `pty: true` opens a lasting terminal for interactive or long-running work.", [
		{
			name: "shell",
			when: "before a call without `pty: true`: omp's own bash rules for builtins, deadlines, background jobs and approval",
			body: () =>
				`# omp's own bash\n\nA call without \`pty: true\`, or one naming a service with \`name\`, runs in omp's own \`bash\` exactly as described here.\n\n${ompBash()}`,
		},
		{
			name: "terminal",
			when: "before setting `pty: true`, sending input to a terminal, or using `monitor` with a `condition` or `judge`",
			body: file("terminal.md"),
		},
		{
			name: "lifecycle",
			when: "before relying on a terminal after its command returned, when a notice mentions a reclaim, or before setting `on_exit: wake`",
			body: file("lifecycle.md"),
		},
		{
			name: "waiting",
			when: "before waiting for something outside your control: a host coming back, CI finishing, a deploy",
			body: file("waiting.md"),
		},
	]);
}

export const writeStdinDocumentation = documented("write_stdin", "Send input to a running terminal; returns output like a bash pty call.", [
	{
		name: "input",
		when: "before sending input, or when input is rejected, cancelled or observes an exit",
		body: file("write-stdin-input.md"),
	},
]);

export const setOnExitDocumentation = documented("set_on_exit", "Change a terminal's on_exit policy without stopping the process.", [
	{
		name: "wake",
		when: "before arming or disarming an exit wake, including after a terminal is evicted",
		body: file("set-on-exit-wake.md"),
	},
]);

export const monitorDocumentation = documented(
	"monitor",
	"Wait for a running terminal's future output: a match, a met judge intent or its end wakes you.",
	[
		{
			name: "subscription",
			when: "before starting or cancelling a monitor, before using `judge`, or after a match, judgment, reminder or input-wait alert",
			body: file("monitor-subscription.md"),
		},
	],
);

export const killSessionDocumentation = documented("kill_session", "Terminate a terminal's process, escalating to SIGKILL after 2 s.", [
	{
		name: "termination",
		when: "before terminating a terminal, or when termination fails or the terminal stays listed",
		body: file("kill-session-termination.md"),
	},
]);

export const listSessionsDocumentation = documented(
	"list_sessions",
	"List this omp run's terminals, running or returned and not yet reclaimed, with lifecycle state.",
	[
		{
			name: "inventory",
			when: "before interpreting the inventory, lifecycle state or exit-wake effects of a listing",
			body: file("list-sessions-inventory.md"),
		},
	],
);
