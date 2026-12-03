"use client";
import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/cva.config";

/** 对账模块统一的原生选择器；参数沿用select，无额外状态或网络副作用。
 * 保留原生键盘/表单语义，统一为项目Input/Button的36px高度、字号、边框和焦点样式。 */
export function ReconciliationSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <div className={cn("relative min-w-0", className)}>
      <select
        {...props}
        className="h-9 w-full min-w-0 appearance-none truncate rounded-md border border-input bg-background bg-none py-1 pl-3 pr-8 font-sans text-sm font-normal text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
      />
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute right-2.5 top-2.5 size-4 text-muted-foreground"
      />
    </div>
  );
}
