import { memo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Icon } from "../ui/Icon";
import { splitMarkdownBlocks } from "./markdownBlocks";

function CodeBlock({ children }: { children?: ReactNode }) {
  const codeRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(codeRef.current?.textContent ?? "");
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="group/code relative">
      <pre ref={codeRef}>{children}</pre>
      <button
        type="button"
        onClick={() => void copy()}
        className="absolute right-2 top-2 rounded-md border border-line bg-surface p-1.5 pointer-coarse:p-2 text-muted opacity-0 pointer-coarse:opacity-100 transition-opacity hover:text-ink focus-visible:opacity-100 group-hover/code:opacity-100"
        aria-label={copied ? "Code copied" : "Copy code"}
      >
        <Icon name={copied ? "check" : "copy"} className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm];

const COMPONENTS: Components = {
  pre: CodeBlock,
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
};

/** One top-level block, parsed again only when its own text changes. */
const MarkdownBlock = memo(function MarkdownBlock({
  content,
}: {
  content: string;
}) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
      {content}
    </ReactMarkdown>
  );
});

/**
 * Replies are markdown, rendered block by block: a streaming reply re-renders
 * on every frame of its reveal, and only its last block has changed, so only
 * that one is parsed again. The blocks render with no wrapper, so the page
 * reads exactly as the whole text parsed at once would.
 */
export const Markdown = memo(function Markdown({
  content,
}: {
  content: string;
}) {
  return splitMarkdownBlocks(content).map((block, index) => (
    // Blocks only ever grow at the end, so a block's place is its identity.
    <MarkdownBlock key={index} content={block} />
  ));
});
