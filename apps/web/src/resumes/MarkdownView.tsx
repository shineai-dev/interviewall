import type { ReactNode } from "react";

interface MarkdownViewProps {
  markdown: string;
  className?: string;
}

type Block =
  | { type: "heading"; depth: number; text: string }
  | { type: "paragraph"; lines: string[] }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "quote"; lines: string[] }
  | { type: "code"; language: string; code: string }
  | { type: "rule" };

function isBlockStart(line: string): boolean {
  return (
    /^(#{1,6})\s+/.test(line) ||
    /^```/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    /^\s*(---+|\*\*\*+)\s*$/.test(line)
  );
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const fence = line.match(/^```(.*)$/);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index] ?? "")) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push({
        type: "code",
        language: fence[1]?.trim() ?? "",
        code: codeLines.join("\n")
      });
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push({
        type: "heading",
        depth: heading[1]!.length,
        text: heading[2]!
      });
      index += 1;
      continue;
    }

    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ type: "rule" });
      index += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index] ?? "")) {
        quoteLines.push((lines[index] ?? "").replace(/^>\s?/, ""));
        index += 1;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+\.\s+(.+)$/);
    if (unordered || ordered) {
      const isOrdered = ordered !== null;
      const items: string[] = [];
      while (index < lines.length) {
        const item = isOrdered
          ? (lines[index] ?? "").match(/^\s*\d+\.\s+(.+)$/)
          : (lines[index] ?? "").match(/^\s*[-*+]\s+(.+)$/);
        if (!item) {
          break;
        }
        items.push(item[1]!);
        index += 1;
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }

    const paragraphLines = [line];
    index += 1;
    while (
      index < lines.length &&
      (lines[index] ?? "").trim() !== "" &&
      !isBlockStart(lines[index] ?? "")
    ) {
      paragraphLines.push(lines[index] ?? "");
      index += 1;
    }
    blocks.push({ type: "paragraph", lines: paragraphLines });
  }

  return blocks;
}

function safeHref(raw: string): string | undefined {
  const value = raw.trim();
  if (
    /^https?:\/\//i.test(value) ||
    /^mailto:/i.test(value) ||
    /^#/.test(value)
  ) {
    return value;
  }
  return undefined;
}

function findClosingParenthesis(text: string, contentStart: number): number {
  let depth = 1;
  for (let index = contentStart; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === "(") {
      depth += 1;
      continue;
    }
    if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function renderInline(
  text: string,
  keyPrefix: string
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let index = 0;
  let textStart = 0;
  let sequence = 0;

  const pushText = (end: number) => {
    if (end > textStart) {
      nodes.push(text.slice(textStart, end));
    }
  };

  const nextKey = () => `${keyPrefix}-${sequence++}`;

  while (index < text.length) {
    if (text.startsWith("![", index)) {
      const labelEnd = text.indexOf("](", index + 2);
      const urlEnd =
        labelEnd === -1 ? -1 : findClosingParenthesis(text, labelEnd + 2);
      if (labelEnd !== -1 && urlEnd !== -1) {
        pushText(index);
        const label = text.slice(index + 2, labelEnd);
        nodes.push(
          <span className="markdown-image-placeholder" key={nextKey()}>
            {label || "图片"}未自动加载
          </span>
        );
        index = urlEnd + 1;
        textStart = index;
        continue;
      }
    }

    if (text[index] === "[") {
      const labelEnd = text.indexOf("](", index + 1);
      const urlEnd =
        labelEnd === -1 ? -1 : findClosingParenthesis(text, labelEnd + 2);
      if (labelEnd !== -1 && urlEnd !== -1) {
        pushText(index);
        const label = text.slice(index + 1, labelEnd);
        const href = safeHref(text.slice(labelEnd + 2, urlEnd));
        nodes.push(
          href ? (
            <a
              href={href}
              key={nextKey()}
              rel="noreferrer noopener"
              target="_blank"
            >
              {renderInline(label, nextKey())}
            </a>
          ) : (
            <span key={nextKey()}>{renderInline(label, nextKey())}</span>
          )
        );
        index = urlEnd + 1;
        textStart = index;
        continue;
      }
    }

    if (text[index] === "`") {
      const end = text.indexOf("`", index + 1);
      if (end !== -1) {
        pushText(index);
        nodes.push(
          <code key={nextKey()}>{text.slice(index + 1, end)}</code>
        );
        index = end + 1;
        textStart = index;
        continue;
      }
    }

    if (text.startsWith("**", index)) {
      const end = text.indexOf("**", index + 2);
      if (end !== -1) {
        pushText(index);
        nodes.push(
          <strong key={nextKey()}>
            {renderInline(text.slice(index + 2, end), nextKey())}
          </strong>
        );
        index = end + 2;
        textStart = index;
        continue;
      }
    }

    if (text[index] === "*" && text[index + 1] !== "*") {
      const end = text.indexOf("*", index + 1);
      if (end !== -1) {
        pushText(index);
        nodes.push(
          <em key={nextKey()}>
            {renderInline(text.slice(index + 1, end), nextKey())}
          </em>
        );
        index = end + 1;
        textStart = index;
        continue;
      }
    }

    index += 1;
  }

  pushText(text.length);
  return nodes;
}

function renderBlock(block: Block, index: number): ReactNode {
  const key = `block-${index}`;
  switch (block.type) {
    case "heading": {
      const Heading = `h${Math.min(block.depth + 1, 6)}` as
        | "h2"
        | "h3"
        | "h4"
        | "h5"
        | "h6";
      return <Heading key={key}>{renderInline(block.text, key)}</Heading>;
    }
    case "paragraph":
      return (
        <p key={key}>
          {block.lines.map((line, lineIndex) => (
            <span key={`${key}-${lineIndex}`}>
              {lineIndex > 0 ? <br /> : null}
              {renderInline(line, `${key}-${lineIndex}`)}
            </span>
          ))}
        </p>
      );
    case "list": {
      const List = block.ordered ? "ol" : "ul";
      return (
        <List key={key}>
          {block.items.map((item, itemIndex) => (
            <li key={`${key}-${itemIndex}`}>
              {renderInline(item, `${key}-${itemIndex}`)}
            </li>
          ))}
        </List>
      );
    }
    case "quote":
      return (
        <blockquote key={key}>
          {block.lines.map((line, lineIndex) => (
            <p key={`${key}-${lineIndex}`}>
              {renderInline(line, `${key}-${lineIndex}`)}
            </p>
          ))}
        </blockquote>
      );
    case "code":
      return (
        <pre key={key} data-language={block.language || undefined}>
          <code>{block.code}</code>
        </pre>
      );
    case "rule":
      return <hr key={key} />;
  }
}

export function MarkdownView({
  markdown,
  className = ""
}: MarkdownViewProps) {
  const blocks = parseBlocks(markdown);
  return (
    <article className={`markdown-view ${className}`.trim()}>
      {blocks.map(renderBlock)}
    </article>
  );
}
