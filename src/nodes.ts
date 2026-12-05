import { isUiNode, type JSX, type JSXNode, jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

export function element<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K]): UiNode {
	const node: JSXNode = jsx(kind, { ...props });
	if (!isUiNode(node)) throw new TypeError(`omp-actual-terminal: jsx(${String(kind)}) did not build a node`);
	return node;
}

export function nodeText(text: string): string {
	return replaceTabs(sanitizeText(text));
}
