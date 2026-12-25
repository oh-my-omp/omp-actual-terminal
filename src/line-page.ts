import type { ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { formatSingleLine } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import type { LineRange } from "@oh-my-pi/pi-coding-agent/tools/line-ranges";
import { resolveTailSelector } from "@oh-my-pi/pi-coding-agent/tools/read-selector";
import { DEFAULT_MAX_BYTES, truncateHeadBytes } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";

export type LinePageRequest = NonNullable<ResolveContext["linePage"]>;

export interface LinePage {
	readonly content: string;
	readonly notes: readonly string[];
	readonly totalLines: number;
}

export function pageLines(url: string, lines: readonly string[], request: LinePageRequest): LinePage {
	const totalLines = lines.length;
	const selector = resolveTailSelector(request.selector, totalLines);
	const ranges: readonly LineRange[] = selector.kind === "lines" ? selector.ranges : [{ startLine: 1, endLine: undefined }];
	const rows: string[] = [];
	const notes: string[] = [];
	const page = (): LinePage => ({ content: rows.join("\n"), notes, totalLines });
	let bytesLeft = DEFAULT_MAX_BYTES;
	for (const { startLine, endLine } of ranges) {
		const end = Math.min(endLine ?? totalLines, totalLines);
		for (let at = startLine; at <= end; at++) {
			const row = formatSingleLine(at, lines[at - 1] ?? "", false, request.numbered);
			const bytes = Buffer.byteLength(row) + Number(rows.length > 0);
			if (rows.length >= request.maxLines || (bytes > bytesLeft && rows.length > 0)) {
				notes.push(`Continue at ${url}:${at}- (${totalLines} lines).`);
				return page();
			}
			if (bytes > bytesLeft) {
				rows.push(truncateHeadBytes(row, bytesLeft).text);
				notes.push(`Line ${at} clipped to the read byte limit.`);
				bytesLeft = 0;
				continue;
			}
			rows.push(row);
			bytesLeft -= bytes;
		}
	}
	if (rows.length === 0) notes.push(`No lines in the requested range (${totalLines} lines).`);
	return page();
}
