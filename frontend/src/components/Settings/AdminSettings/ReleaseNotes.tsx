import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import { ChevronDown, ExternalLink } from "lucide-react";
import { useT } from "@/i18n";

/** 只将 XHub 官方合并请求与版本比较渲染为链接。Markdown 传入地址与原文，
 * 目标不符或协议已被过滤时只保留文字，避免发布说明引入外站资源或可执行内容。 */
const ReleaseLink: NonNullable<Components["a"]> = ({ href, children }) => {
  const t = useT();
  const pr = href?.match(/^https:\/\/github\.com\/XGrowthLab\/xhub\/pull\/(\d+)$/i);
  const compare = /^https:\/\/github\.com\/XGrowthLab\/xhub\/compare\/v[\w.-]+\.\.\.v[\w.-]+$/i;
  if (!href || (!pr && !compare.test(href))) return <>{children}</>;
  const hasAuthor = typeof children === "string" && /^@[\w-]+$/.test(children);
  return (
    <>
      {pr && hasAuthor && <span className="mr-1.5 text-muted-foreground">{children} </span>}
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
        aria-label={pr ? t("versionUpdates.pr", { number: pr[1] }) : undefined}
      >
        {pr ? "#" + pr[1] : t("versionUpdates.changelog")}
        <ExternalLink aria-hidden className="size-3.5" />
      </a>
    </>
  );
};

/** 更新页按候选版本显示只读说明。传入执行器返回的原文，返回可键盘展开的区域。
 * 仅整理 GitHub 自动生成的标题和链接，保留实际变更说明。禁止 HTML、图片和表单，
 * 不请求发布源，轮询内容未变时复用结果，切换语言时刷新内置标签。 */
export const ReleaseNotes = memo(function ReleaseNotes({ notes }: { notes: string }) {
  const t = useT();
  const markdown = notes
    .replace(/^## What's Changed[ \t]*$/gim, "## " + t("versionUpdates.changes"))
    .replace(/ by (@[\w-]+) in (https:\/\/github\.com\/XGrowthLab\/xhub\/pull\/\d+)[ \t]*$/gim, " [$1]($2)")
    .replace(
      /^\*\*Full Changelog\*\*: (https:\/\/github\.com\/XGrowthLab\/xhub\/compare\/v[\w.-]+\.\.\.v[\w.-]+)[ \t]*$/gim,
      "[$1]($1)",
    );
  return (
    <details className="group/notes border-t pt-3 text-sm">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded font-medium hover:text-primary focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronDown
          aria-hidden
          className="size-4 -rotate-90 transition-transform group-open/notes:rotate-0 motion-reduce:transition-none"
        />
        {t("versionUpdates.notes")}
      </summary>
      <div className="mt-3 space-y-3 rounded-lg bg-muted/40 p-4 leading-relaxed [overflow-wrap:anywhere] [&_h2]:font-semibold [&_h2]:text-sm [&_li]:pl-1 [&_li::marker]:text-primary [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:whitespace-pre-wrap [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5">
        <Markdown
          skipHtml
          unwrapDisallowed
          allowedElements={[
            "p",
            "ul",
            "ol",
            "li",
            "strong",
            "em",
            "pre",
            "code",
            "a",
            "br",
            "h1",
            "h2",
            "h3",
            "h4",
            "blockquote",
          ]}
          components={{ a: ReleaseLink }}
        >
          {markdown}
        </Markdown>
      </div>
    </details>
  );
});
