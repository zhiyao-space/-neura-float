import { useMemo, useRef, useState } from "react";

/**
 * 可搜索的模型选择器：输入框即筛选框，聚焦弹出过滤后的模型列表，
 * 点击选项选中；手动输入后按回车直接采用所输内容（保留手输自定义模型的能力）。
 * options 为空时退化为普通文本输入。
 */
export function SearchableModelPicker({
    options,
    value,
    onChange,
    placeholder,
    ariaLabel,
    className,
}: {
    options: string[];
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    ariaLabel?: string;
    className?: string;
}) {
    const [open, setOpen] = useState(false);
    const [filter, setFilter] = useState("");
    const blurTimer = useRef<number | null>(null);

    const filtered = useMemo(() => {
        const keyword = filter.trim().toLowerCase();
        if (!keyword) return options;
        return options.filter(m => m.toLowerCase().includes(keyword));
    }, [filter, options]);

    const inputClassName = className ?? "ui-select flex-1";

    return (
        <div className="relative flex-1">
            <input
                type="text"
                aria-label={ariaLabel}
                value={open ? filter : value}
                placeholder={placeholder}
                onFocus={() => {
                    if (blurTimer.current) window.clearTimeout(blurTimer.current);
                    setOpen(true);
                    setFilter("");
                }}
                onChange={(event) => {
                    setFilter(event.target.value);
                    if (!open) setOpen(true);
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter") {
                        const typed = filter.trim();
                        if (typed) onChange(typed);
                        setOpen(false);
                        (event.target as HTMLInputElement).blur();
                    }
                    if (event.key === "Escape") {
                        setOpen(false);
                        (event.target as HTMLInputElement).blur();
                    }
                }}
                onBlur={() => {
                    blurTimer.current = window.setTimeout(() => setOpen(false), 120);
                }}
                className={inputClassName}
            />
            {open && options.length > 0 && (
                <div
                    className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-xl border border-[var(--c-card-border)] bg-[var(--c-input)] shadow-lg"
                    onMouseDown={(event) => event.preventDefault()}
                >
                    {filtered.length === 0 ? (
                        <div className="px-3 py-2.5 text-xs opacity-60">无匹配模型，按回车可直接使用所输内容</div>
                    ) : (
                        filtered.map(m => (
                            <button
                                key={m}
                                type="button"
                                onClick={() => {
                                    onChange(m);
                                    setOpen(false);
                                }}
                                className={`block w-full truncate px-3 py-2.5 text-left text-xs transition-colors hover:bg-black/5 ${m === value ? "font-bold text-black" : "text-gray-700"}`}
                            >
                                {m}
                            </button>
                        ))
                    )}
                </div>
            )}
        </div>
    );
}
