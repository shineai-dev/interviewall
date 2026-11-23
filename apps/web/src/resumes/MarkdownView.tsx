import ReactMarkdown from "react-markdown";

interface MarkdownViewProps {
  markdown: string;
  className?: string;
}

function safeUrl(url: string): string | null {
  const value = url.trim();
  return /^(https?:\/\/|mailto:|#)/i.test(value) ? value : null;
}

export function MarkdownView({
  markdown,
  className = ""
}: MarkdownViewProps) {
  return (
    <article className={`markdown-view ${className}`.trim()}>
      <ReactMarkdown
        skipHtml
        urlTransform={safeUrl}
        components={{
          h1: ({ node: _node, ...props }) => <h2 {...props} />,
          h2: ({ node: _node, ...props }) => <h2 {...props} />,
          a: ({ node: _node, href, children, ...props }) => {
            const safeHref = href ? safeUrl(href) : null;
            return safeHref ? (
              <a
                {...props}
                href={safeHref}
                rel="noreferrer noopener"
                target="_blank"
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            );
          },
          img: ({ node: _node, alt }) => (
            <span className="markdown-image-placeholder">
              {alt || "图片"}未自动加载
            </span>
          )
        }}
      >
        {markdown}
      </ReactMarkdown>
    </article>
  );
}
