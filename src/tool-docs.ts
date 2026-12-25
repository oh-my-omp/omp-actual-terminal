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
			when: "before ending your run or going idle with a terminal open, when an operation answers that a terminal is unknown, closed or another agent's, or before setting `on_exit: wake`",
			body: file("lifecycle.md"),
		},
		{
			name: "waiting",
			when: "before waiting for something outside your control: a host coming back, CI finishing, a deploy",
			body: file("waiting.md"),
		},
	]);
}

export const terminalStepsDocumentation = documented(
	"terminal_steps",
	"Type, press keys and wait in a terminal you opened, one operation per line; returns the screen.",
	[
		{
			name: "operations",
			when: "before the first call, or when operations are rejected, move to the background, stop early or never match",
			body: file("terminal-steps-operations.md"),
		},
	],
);

export const setOnExitDocumentation = documented("set_on_exit", "Change a terminal's on_exit policy without stopping the process.", [
	{
		name: "wake",
		when: "before arming or disarming an exit wake",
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

export const killSessionDocumentation = documented("kill_session", "End a terminal you opened, escalating to SIGKILL after 2 s.", [
	{
		name: "termination",
		when: "before terminating a terminal, or when termination fails",
		body: file("kill-session-termination.md"),
	},
]);

export const listSessionsDocumentation = documented(
	"list_sessions",
	"List the terminals you opened that are still open, with their `job_id` and state.",
	[
		{
			name: "inventory",
			when: "before interpreting a listing, or when looking for a terminal it does not show",
			body: file("list-sessions-inventory.md"),
		},
	],
);
