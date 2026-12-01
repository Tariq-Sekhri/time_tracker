import {type ComponentType, type ReactNode, useMemo, useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {getCategoryColor} from "../Screens/Calander/utils";
import {literalMatchPattern, literalPatternText} from "../utils/matchPattern";
import {
    request,
    type MobileAppGroup,
    type MobileAppRules,
    type MobileCategory,
    type MobileCategoryRegex,
    type MobileSkippedApp,
    type MobileState,
} from "./api";
import {compilePattern, unsupportedMobilePatterns} from "./desktopCalendar";

type RulesTab = "rules" | "categories" | "groups" | "skipped";
type RuleSort = "priority" | "pattern" | "category" | "recent";
type PatternMode = "literal" | "regex";

export type AppRulesScreenProps = {
    state: MobileState;
    act: (action: () => Promise<unknown>, message?: string) => Promise<boolean>;
    busy: boolean;
    Card: ComponentType<{children: ReactNode; className?: string}>;
    Modal: ComponentType<{title: string; close: () => void; children: ReactNode}>;
    Empty: ComponentType<{children: ReactNode}>;
};

type CategoryDraft = {
    id?: number;
    parent_id: number | null;
    name: string;
    priority: string;
    color: string;
    useAutoColor: boolean;
    regex_enabled: boolean;
    is_visible: boolean;
    in_stats: boolean;
};

type RuleDraft = {
    id?: number;
    category_id: number;
    mode: PatternMode;
    literalText: string;
    regexText: string;
};

type GroupDraft = {
    id?: number;
    name: string;
    mode: PatternMode;
    literalText: string;
    regexText: string;
};

type SkippedConfirm =
    | {kind: "add"; pattern: string; count: number}
    | {kind: "remove"; row: MobileSkippedApp}
    | {kind: "clear"};

type SkippedEdit = {
    id: number;
    mode: PatternMode;
    literalText: string;
    regexText: string;
};

const PAGE_SIZE = 50;
const EMPTY_RULES: MobileAppRules = {categories: [], regexes: [], appGroups: [], skippedApps: []};

function isMiscellaneousCategory(cat: MobileCategory | undefined): boolean {
    return !!cat && cat.parent_id == null && cat.name.trim().toLowerCase() === "miscellaneous";
}

function isCatchAllRule(rule: MobileCategoryRegex, cat: MobileCategory | undefined): boolean {
    return isMiscellaneousCategory(cat) && rule.pattern === ".*";
}

function initialPatternState(pattern: string): {mode: PatternMode; literalText: string; regexText: string} {
    const literal = pattern ? literalPatternText(pattern) : "";
    if (literal !== null) {
        return {mode: "literal", literalText: literal, regexText: pattern};
    }
    return {mode: "regex", literalText: "", regexText: pattern};
}

function activePatternFromDraft(draft: {mode: PatternMode; literalText: string; regexText: string}): string {
    return draft.mode === "literal" ? literalMatchPattern(draft.literalText) : draft.regexText;
}

function PatternField(props: {
    label: string;
    mode: PatternMode;
    literalText: string;
    regexText: string;
    onChange: (next: {mode: PatternMode; literalText: string; regexText: string}) => void;
    placeholderLiteral?: string;
    placeholderRegex?: string;
}) {
    const {mode, literalText, regexText, onChange} = props;
    const effective = mode === "literal" ? literalMatchPattern(literalText) : regexText;
    const canSwitchToLiteral = literalPatternText(regexText) !== null;
    const hasRegexError = mode === "regex" && regexText.trim().length > 0 && compilePattern(regexText) === null;

    const switchMode = (nextMode: PatternMode) => {
        if (nextMode === mode) return;
        if (nextMode === "regex") {
            onChange({
                mode: "regex",
                literalText,
                regexText: literalText.length > 0 ? literalMatchPattern(literalText) : regexText,
            });
            return;
        }
        const literal = regexText.length === 0 ? "" : literalPatternText(regexText);
        if (literal !== null) {
            onChange({mode: "literal", literalText: literal, regexText});
        }
    };

    return (
        <div className="pattern-field">
            <div className="pattern-mode-row" role="group" aria-label="Match mode">
                <button
                    type="button"
                    className={mode === "literal" ? "selected" : ""}
                    onClick={() => switchMode("literal")}
                    disabled={mode === "regex" && !canSwitchToLiteral}
                    title={mode === "regex" && !canSwitchToLiteral ? "Custom regex cannot be simplified to plain text" : undefined}
                >
                    Contains text
                </button>
                <button
                    type="button"
                    className={mode === "regex" ? "selected" : ""}
                    onClick={() => switchMode("regex")}
                >
                    Custom regex
                </button>
            </div>
            <label>
                {props.label}
                {mode === "literal" ? (
                    <input
                        value={literalText}
                        maxLength={500}
                        placeholder={props.placeholderLiteral ?? "e.g. YouTube"}
                        onChange={event => {
                            const val = event.target.value;
                            onChange({mode: "literal", literalText: val, regexText: val ? literalMatchPattern(val) : ""});
                        }}
                    />
                ) : (
                    <input
                        className="mono-input"
                        value={regexText}
                        maxLength={500}
                        placeholder={props.placeholderRegex ?? "e.g. (?:YouTube|Vimeo)"}
                        onChange={event => onChange({mode: "regex", literalText, regexText: event.target.value})}
                    />
                )}
            </label>
            <small className="pattern-help">
                {mode === "literal" ? (
                    <>Stored pattern: <code>{effective || "—"}</code></>
                ) : hasRegexError ? (
                    <span className="pattern-warn">Regex syntax could not be compiled in JS preview (leading spaces are preserved on save).</span>
                ) : (
                    "Case-sensitive Rust/JS regex. Leading and trailing spaces are preserved."
                )}
            </small>
        </div>
    );
}

export default function AppRulesScreen({state, act, busy, Card, Modal, Empty}: AppRulesScreenProps) {
    const [tab, setTab] = useState<RulesTab>("rules");
    const rulesQuery = useQuery({
        queryKey: ["mobile-data", "rules"],
        queryFn: () => request("rules.get"),
    });
    const rules = rulesQuery.data ?? EMPTY_RULES;
    const unsupported = useMemo(() => unsupportedMobilePatterns(rules), [rules]);

    const [ruleSearch, setRuleSearch] = useState("");
    const [categoryFilter, setCategoryFilter] = useState<string>("all");
    const [ruleSort, setRuleSort] = useState<RuleSort>("priority");
    const [groupByCategory, setGroupByCategory] = useState(false);
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

    const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
    const [deletingRule, setDeletingRule] = useState<MobileCategoryRegex | null>(null);

    const [categoryDraft, setCategoryDraft] = useState<CategoryDraft | null>(null);
    const [deletingCategory, setDeletingCategory] = useState<MobileCategory | null>(null);

    const [groupSearch, setGroupSearch] = useState("");
    const [groupDraft, setGroupDraft] = useState<GroupDraft | null>(null);
    const [deletingGroup, setDeletingGroup] = useState<MobileAppGroup | null>(null);

    const [skippedDraft, setSkippedDraft] = useState<{mode: PatternMode; literalText: string; regexText: string}>({
        mode: "literal",
        literalText: "",
        regexText: "",
    });
    const [skippedEdit, setSkippedEdit] = useState<SkippedEdit | null>(null);
    const [skippedConfirm, setSkippedConfirm] = useState<SkippedConfirm | null>(null);

    const categoryById = useMemo(
        () => new Map(rules.categories.map(cat => [cat.id, cat])),
        [rules.categories],
    );

    const categoryLabel = (cat: MobileCategory | undefined): string => {
        if (!cat) return "Unknown";
        const parent = cat.parent_id != null ? categoryById.get(cat.parent_id) : undefined;
        return parent ? `${parent.name} › ${cat.name}` : cat.name;
    };

    const sortedCategoryTree = useMemo(() => {
        const byParent = new Map<number | null, MobileCategory[]>();
        for (const cat of rules.categories) {
            const key = cat.parent_id != null && categoryById.has(cat.parent_id) ? cat.parent_id : null;
            const list = byParent.get(key) ?? [];
            list.push(cat);
            byParent.set(key, list);
        }
        for (const list of byParent.values()) {
            list.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
        }
        const roots = byParent.get(null) ?? [];
        return roots.map(root => ({
            parent: root,
            subcategories: byParent.get(root.id) ?? [],
        }));
    }, [rules.categories, categoryById]);

    const categorySelectOptions = useMemo(() => {
        const opts: {id: number; label: string; category: MobileCategory}[] = [];
        for (const group of sortedCategoryTree) {
            opts.push({id: group.parent.id, label: group.parent.name, category: group.parent});
            for (const sub of group.subcategories) {
                opts.push({id: sub.id, label: `${group.parent.name} › ${sub.name}`, category: sub});
            }
        }
        return opts;
    }, [sortedCategoryTree]);

    const filteredRules = useMemo(() => {
        const needle = ruleSearch.trim().toLowerCase();
        const filterId = categoryFilter === "all" ? null : Number(categoryFilter);
        const list = rules.regexes.filter(rule => {
            if (filterId !== null && rule.category_id !== filterId) return false;
            if (!needle) return true;
            const cat = categoryById.get(rule.category_id);
            const label = categoryLabel(cat).toLowerCase();
            return rule.pattern.toLowerCase().includes(needle) || label.includes(needle);
        });
        list.sort((a, b) => {
            const catA = categoryById.get(a.category_id);
            const catB = categoryById.get(b.category_id);
            if (ruleSort === "pattern") {
                return a.pattern.localeCompare(b.pattern) || b.id - a.id;
            }
            if (ruleSort === "category") {
                return categoryLabel(catA).localeCompare(categoryLabel(catB)) || a.pattern.localeCompare(b.pattern);
            }
            if (ruleSort === "recent") {
                return b.id - a.id;
            }
            const prioDiff = (catB?.priority ?? -9999) - (catA?.priority ?? -9999);
            if (prioDiff !== 0) return prioDiff;
            const subDiff = (catB?.parent_id != null ? 1 : 0) - (catA?.parent_id != null ? 1 : 0);
            if (subDiff !== 0) return subDiff;
            const nameDiff = categoryLabel(catA).localeCompare(categoryLabel(catB));
            if (nameDiff !== 0) return nameDiff;
            return b.id - a.id;
        });
        return list;
    }, [rules.regexes, ruleSearch, categoryFilter, ruleSort, categoryById]);

    const shownRules = useMemo(
        () => filteredRules.slice(0, visibleCount),
        [filteredRules, visibleCount],
    );
    const hasMoreRules = shownRules.length < filteredRules.length;

    const groupedShownRules = useMemo(() => {
        const groups: {category: MobileCategory | undefined; categoryId: number; items: MobileCategoryRegex[]}[] = [];
        const byCat = new Map<number, MobileCategoryRegex[]>();
        for (const rule of shownRules) {
            const arr = byCat.get(rule.category_id) ?? [];
            arr.push(rule);
            byCat.set(rule.category_id, arr);
        }
        for (const [categoryId, items] of byCat) {
            groups.push({category: categoryById.get(categoryId), categoryId, items});
        }
        groups.sort((a, b) => (b.category?.priority ?? -9999) - (a.category?.priority ?? -9999) || categoryLabel(a.category).localeCompare(categoryLabel(b.category)));
        return groups;
    }, [shownRules, categoryById]);

    const filteredGroups = useMemo(() => {
        const needle = groupSearch.trim().toLowerCase();
        return rules.appGroups.filter(group =>
            !needle || group.name.toLowerCase().includes(needle) || group.pattern.toLowerCase().includes(needle),
        );
    }, [rules.appGroups, groupSearch]);

    const resetRulePagination = () => setVisibleCount(PAGE_SIZE);

    const openNewRule = () => {
        const defaultCat = categorySelectOptions.find(opt => !isMiscellaneousCategory(opt.category))?.id
            ?? categorySelectOptions[0]?.id;
        if (defaultCat == null) return;
        setRuleDraft({id: undefined, category_id: defaultCat, mode: "literal", literalText: "", regexText: ""});
    };

    const openEditRule = (rule: MobileCategoryRegex) => {
        setRuleDraft({
            id: rule.id,
            category_id: rule.category_id,
            ...initialPatternState(rule.pattern),
        });
    };

    const saveRule = async () => {
        if (!ruleDraft) return;
        const pattern = activePatternFromDraft(ruleDraft);
        if (!pattern.trim()) return;
        const ok = await act(async () => {
            if (ruleDraft.id != null) {
                await request("rules.regex.update", {id: ruleDraft.id, category_id: ruleDraft.category_id, pattern});
            } else {
                await request("rules.regex.create", {category_id: ruleDraft.category_id, pattern});
            }
        }, ruleDraft.id != null ? "Matching rule updated" : "Matching rule added");
        if (ok) setRuleDraft(null);
    };

    const openNewCategory = (parent: MobileCategory | null) => {
        const basePriority = parent ? Math.max(parent.priority, 10) : 10;
        const seedColor = parent?.color || "#3b82f6";
        setCategoryDraft({
            parent_id: parent?.id ?? null,
            name: "",
            priority: String(basePriority),
            color: seedColor,
            useAutoColor: parent ? parent.color == null : true,
            regex_enabled: true,
            is_visible: true,
            in_stats: true,
        });
    };

    const openEditCategory = (cat: MobileCategory) => {
        setCategoryDraft({
            id: cat.id,
            parent_id: cat.parent_id,
            name: cat.name,
            priority: String(cat.priority),
            color: cat.color || getCategoryColor(cat.name, null),
            useAutoColor: cat.color == null,
            regex_enabled: cat.regex_enabled,
            is_visible: cat.is_visible,
            in_stats: cat.in_stats,
        });
    };

    const saveCategory = async () => {
        if (!categoryDraft) return;
        const trimmedName = categoryDraft.name.trim();
        if (!trimmedName) return;
        const parsedPriority = Number(categoryDraft.priority);
        const priority = Number.isFinite(parsedPriority) ? Math.trunc(parsedPriority) : 0;
        const color = categoryDraft.useAutoColor ? null : categoryDraft.color;
        const ok = await act(async () => {
            if (categoryDraft.id != null) {
                await request("rules.category.update", {
                    id: categoryDraft.id,
                    name: trimmedName,
                    priority,
                    color,
                    regex_enabled: categoryDraft.regex_enabled,
                    is_visible: categoryDraft.is_visible,
                    in_stats: categoryDraft.in_stats,
                });
            } else {
                await request("rules.category.create", {
                    name: trimmedName,
                    priority,
                    color,
                    parent_id: categoryDraft.parent_id,
                    regex_enabled: categoryDraft.regex_enabled,
                    is_visible: categoryDraft.is_visible,
                    in_stats: categoryDraft.in_stats,
                });
            }
        }, categoryDraft.id != null ? "Category updated" : "Category created");
        if (ok) setCategoryDraft(null);
    };

    const deleteCategoryStats = useMemo(() => {
        if (!deletingCategory) return {subCount: 0, ruleCount: 0};
        const subIds = rules.categories.filter(c => c.parent_id === deletingCategory.id).map(c => c.id);
        const targetIds = new Set([deletingCategory.id, ...subIds]);
        const ruleCount = rules.regexes.filter(r => targetIds.has(r.category_id)).length;
        return {subCount: subIds.length, ruleCount};
    }, [deletingCategory, rules.categories, rules.regexes]);

    const saveGroup = async () => {
        if (!groupDraft) return;
        const name = groupDraft.name.trim();
        const pattern = activePatternFromDraft(groupDraft);
        if (!name || !pattern.trim()) return;
        const ok = await act(async () => {
            if (groupDraft.id != null) {
                await request("rules.group.update", {id: groupDraft.id, name, pattern});
            } else {
                await request("rules.group.create", {name, pattern});
            }
        }, groupDraft.id != null ? "App group updated" : "App group added");
        if (ok) setGroupDraft(null);
    };

    const requestAddSkipped = async () => {
        const pattern = activePatternFromDraft(skippedDraft);
        if (!pattern.trim()) return;
        await act(async () => {
            const count = await request("skipped.count", {pattern});
            setSkippedConfirm({kind: "add", pattern, count});
        });
    };

    const saveSkippedEdit = async () => {
        if (!skippedEdit) return;
        const pattern = activePatternFromDraft(skippedEdit);
        if (!pattern.trim()) return;
        const ok = await act(() => request("skipped.update", {id: skippedEdit.id, pattern}), "Skipped rule updated");
        if (ok) setSkippedEdit(null);
    };

    const commitSkippedConfirm = async () => {
        if (!skippedConfirm) return;
        const ok = await act(
            () =>
                skippedConfirm.kind === "add"
                    ? request("skipped.add", {pattern: skippedConfirm.pattern})
                    : skippedConfirm.kind === "remove"
                        ? request("skipped.delete", {id: skippedConfirm.row.id})
                        : request("skipped.clear"),
            "Skipped apps updated",
        );
        if (ok) {
            if (skippedConfirm.kind === "add") {
                setSkippedDraft({mode: "literal", literalText: "", regexText: ""});
            }
            setSkippedConfirm(null);
        }
    };

    const renderRuleRow = (rule: MobileCategoryRegex, showCategory: boolean) => {
        const cat = categoryById.get(rule.category_id);
        const catchAll = isCatchAllRule(rule, cat);
        const color = getCategoryColor(cat?.name ?? "Other", cat?.color);
        return (
            <div className="rule-row" key={rule.id}>
                <div className="rule-main">
                    <div className="rule-top">
                        <code className="rule-pattern">{rule.pattern}</code>
                    </div>
                    <div className="rule-meta">
                        {showCategory && (
                            <span className="rule-cat">
                                <span className="category-swatch" style={{background: color}} />
                                {categoryLabel(cat)}
                            </span>
                        )}
                        <div className="rule-badges">
                            {catchAll && <span className="badge">Catch-all</span>}
                            {cat && !cat.regex_enabled && <span className="badge muted-badge">Regex off</span>}
                            {cat && !cat.is_visible && <span className="badge muted-badge">Hidden</span>}
                        </div>
                    </div>
                </div>
                {!catchAll && (
                    <div className="rule-actions">
                        <button type="button" onClick={() => openEditRule(rule)} aria-label={`Edit rule ${rule.pattern}`}>Edit</button>
                        <button type="button" className="danger" onClick={() => setDeletingRule(rule)} aria-label={`Delete rule ${rule.pattern}`}>Delete</button>
                    </div>
                )}
            </div>
        );
    };

    const renderCategoryRow = (cat: MobileCategory, isSubcategory: boolean) => {
        const isMisc = isMiscellaneousCategory(cat);
        const ruleCount = rules.regexes.filter(r => r.category_id === cat.id).length;
        const swatch = getCategoryColor(cat.name, cat.color);
        return (
            <div className={isSubcategory ? "subcategory-row" : "category-row"} key={cat.id}>
                <div className="rule-main">
                    <div className="rule-top">
                        <span className="category-swatch" style={{background: swatch}} />
                        <strong>{cat.name}</strong>
                        <span className="badge">P{cat.priority}</span>
                        {isMisc && <span className="badge">Default</span>}
                    </div>
                    <div className="rule-badges">
                        <span className="badge">{ruleCount} {ruleCount === 1 ? "rule" : "rules"}</span>
                        {!cat.regex_enabled && <span className="badge muted-badge">Regex off</span>}
                        {!cat.is_visible && <span className="badge muted-badge">Hidden</span>}
                        {!cat.in_stats && <span className="badge muted-badge">No stats</span>}
                    </div>
                </div>
                <div className="rule-actions">
                    {!isSubcategory && (
                        <button type="button" onClick={() => openNewCategory(cat)} aria-label={`Add subcategory under ${cat.name}`}>+ Sub</button>
                    )}
                    <button type="button" onClick={() => openEditCategory(cat)} aria-label={`Edit category ${cat.name}`}>Edit</button>
                    {!isMisc && (
                        <button type="button" className="danger" onClick={() => setDeletingCategory(cat)} aria-label={`Delete category ${cat.name}`}>Delete</button>
                    )}
                </div>
            </div>
        );
    };

    return (
        <>
            <div className="rules-tabs" role="tablist" aria-label="App rules sections">
                <button type="button" role="tab" aria-selected={tab === "rules"} onClick={() => setTab("rules")}>Matching rules</button>
                <button type="button" role="tab" aria-selected={tab === "categories"} onClick={() => setTab("categories")}>Categories</button>
                <button type="button" role="tab" aria-selected={tab === "groups"} onClick={() => setTab("groups")}>App Groups</button>
                <button type="button" role="tab" aria-selected={tab === "skipped"} onClick={() => setTab("skipped")}>Skipped Apps</button>
            </div>

            {rulesQuery.error && <p role="alert">Could not load app rules.</p>}
            {unsupported.length > 0 && <details className="error">
                <summary>{unsupported.length} {unsupported.length === 1 ? "pattern needs" : "patterns need"} changes to sync and run on this phone</summary>
                <ul>{unsupported.map(pattern => <li key={pattern}><code>{pattern}</code></li>)}</ul>
            </details>}
            {rulesQuery.isPending && !rulesQuery.data && <p className="muted">Loading app rules…</p>}

            {tab === "rules" && (
                <>
                    <Card className="rules-controls">
                        <div className="row wrap">
                            <h2>Matching rules ({rules.regexes.length})</h2>
                            <button type="button" className="primary" onClick={openNewRule} disabled={categorySelectOptions.length === 0}>
                                + Add rule
                            </button>
                        </div>
                        <div className="rules-filters">
                            <input
                                type="search"
                                aria-label="Search matching rules"
                                placeholder="Search pattern or category…"
                                value={ruleSearch}
                                onChange={event => {
                                    setRuleSearch(event.target.value);
                                    resetRulePagination();
                                }}
                            />
                            <select
                                aria-label="Filter by category"
                                value={categoryFilter}
                                onChange={event => {
                                    setCategoryFilter(event.target.value);
                                    resetRulePagination();
                                }}
                            >
                                <option value="all">All categories</option>
                                {categorySelectOptions.map(opt => (
                                    <option key={opt.id} value={String(opt.id)}>{opt.label}</option>
                                ))}
                            </select>
                            <select
                                aria-label="Sort matching rules"
                                value={ruleSort}
                                onChange={event => {
                                    setRuleSort(event.target.value as RuleSort);
                                    resetRulePagination();
                                }}
                            >
                                <option value="priority">Evaluation order</option>
                                <option value="pattern">Pattern (A–Z)</option>
                                <option value="category">Category (A–Z)</option>
                                <option value="recent">Newest first</option>
                            </select>
                        </div>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={groupByCategory}
                                onChange={event => {
                                    setGroupByCategory(event.target.checked);
                                    resetRulePagination();
                                }}
                            />
                            Group by category
                        </label>
                    </Card>

                    {filteredRules.length === 0 ? (
                        <Empty>{rules.regexes.length === 0 ? "No matching rules yet." : "No rules match this filter."}</Empty>
                    ) : groupByCategory ? (
                        groupedShownRules.map(group => (
                            <Card key={group.categoryId} className="rules-group-card">
                                <div className="row">
                                    <h3>
                                        <span className="category-swatch" style={{background: getCategoryColor(group.category?.name ?? "Other", group.category?.color)}} />
                                        {categoryLabel(group.category)}
                                    </h3>
                                    <small>{group.items.length}</small>
                                </div>
                                {group.items.map(rule => renderRuleRow(rule, false))}
                            </Card>
                        ))
                    ) : (
                        <Card>
                            {shownRules.map(rule => renderRuleRow(rule, true))}
                        </Card>
                    )}

                    {filteredRules.length > 0 && (
                        <div className="rules-pagination">
                            <small className="muted">Showing {shownRules.length} of {filteredRules.length} rules</small>
                            {hasMoreRules && (
                                <button type="button" onClick={() => setVisibleCount(n => n + PAGE_SIZE)}>
                                    Show more ({filteredRules.length - shownRules.length} remaining)
                                </button>
                            )}
                        </div>
                    )}
                </>
            )}

            {tab === "categories" && (
                <>
                    <Card>
                        <div className="row">
                            <h2>Categories ({rules.categories.length})</h2>
                            <button type="button" className="primary" onClick={() => openNewCategory(null)}>+ Add category</button>
                        </div>
                        <p className="muted">Higher priority matches first. Subcategories are checked before top-level defaults.</p>
                    </Card>
                    {sortedCategoryTree.length === 0 ? (
                        <Empty>No categories found.</Empty>
                    ) : (
                        sortedCategoryTree.map(group => (
                            <Card key={group.parent.id} className="category-card">
                                {renderCategoryRow(group.parent, false)}
                                {group.subcategories.map(sub => renderCategoryRow(sub, true))}
                            </Card>
                        ))
                    )}
                </>
            )}

            {tab === "groups" && (
                <>
                    <Card>
                        <div className="row">
                            <h2>App Groups ({rules.appGroups.length})</h2>
                            <button
                                type="button"
                                className="primary"
                                onClick={() => setGroupDraft({name: "", mode: "literal", literalText: "", regexText: ""})}
                            >
                                + Add group
                            </button>
                        </div>
                        <p className="muted">Combine matching apps/titles under one shared label in usage charts and calendar details.</p>
                        {rules.appGroups.length > 5 && (
                            <input
                                type="search"
                                aria-label="Search app groups"
                                placeholder="Search app groups…"
                                value={groupSearch}
                                onChange={event => setGroupSearch(event.target.value)}
                            />
                        )}
                    </Card>
                    {filteredGroups.length === 0 ? (
                        <Empty>{rules.appGroups.length === 0 ? "No app groups yet." : "No app groups match your search."}</Empty>
                    ) : (
                        <Card>
                            {filteredGroups.map(group => (
                                <div className="rule-row" key={group.id}>
                                    <div className="rule-main">
                                        <strong>{group.name}</strong>
                                        <code className="rule-pattern">{group.pattern}</code>
                                    </div>
                                    <div className="rule-actions">
                                        <button
                                            type="button"
                                            onClick={() => setGroupDraft({id: group.id, name: group.name, ...initialPatternState(group.pattern)})}
                                            aria-label={`Edit app group ${group.name}`}
                                        >
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            className="danger"
                                            onClick={() => setDeletingGroup(group)}
                                            aria-label={`Delete app group ${group.name}`}
                                        >
                                            Delete
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </Card>
                    )}
                </>
            )}

            {tab === "skipped" && (
                <>
                    <Card>
                        <h2>Skipped Apps ({rules.skippedApps.length})</h2>
                        <p className="muted">Logs whose package name, app label, or window title matches any pattern are ignored and excluded.</p>
                        <form
                            onSubmit={event => {
                                event.preventDefault();
                                void requestAddSkipped();
                            }}
                        >
                            <PatternField
                                label="Package, app label, or title pattern"
                                mode={skippedDraft.mode}
                                literalText={skippedDraft.literalText}
                                regexText={skippedDraft.regexText}
                                onChange={setSkippedDraft}
                                placeholderLiteral="e.g. System UI"
                                placeholderRegex="e.g. ^com\.android\.systemui$"
                            />
                            <button
                                className="primary"
                                disabled={busy || !activePatternFromDraft(skippedDraft).trim()}
                            >
                                Add skip pattern…
                            </button>
                        </form>
                    </Card>
                    {rules.skippedApps.length === 0 ? (
                        <Empty>No skipped apps.</Empty>
                    ) : (
                        <Card>
                            {rules.skippedApps.map(row => (
                                <div className="rule-row" key={row.id}>
                                    <div className="rule-main">
                                        <code className="rule-pattern">{row.pattern}</code>
                                    </div>
                                    <div className="rule-actions">
                                        <button
                                            type="button"
                                            onClick={() => setSkippedEdit({id: row.id, ...initialPatternState(row.pattern)})}
                                            aria-label={`Edit skipped pattern ${row.pattern}`}
                                        >
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            className="danger"
                                            onClick={() => setSkippedConfirm({kind: "remove", row})}
                                            aria-label={`Remove skipped pattern ${row.pattern}`}
                                        >
                                            Remove
                                        </button>
                                    </div>
                                </div>
                            ))}
                            <button
                                type="button"
                                className="danger"
                                onClick={() => setSkippedConfirm({kind: "clear"})}
                            >
                                Clear all patterns…
                            </button>
                        </Card>
                    )}
                </>
            )}

            {ruleDraft && (
                <Modal title={ruleDraft.id != null ? "Edit matching rule" : "Add matching rule"} close={() => setRuleDraft(null)}>
                    <form
                        onSubmit={event => {
                            event.preventDefault();
                            void saveRule();
                        }}
                    >
                        <label>
                            Category
                            <select
                                value={String(ruleDraft.category_id)}
                                onChange={event => setRuleDraft({...ruleDraft, category_id: Number(event.target.value)})}
                            >
                                {categorySelectOptions.map(opt => (
                                    <option key={opt.id} value={String(opt.id)}>{opt.label}</option>
                                ))}
                            </select>
                        </label>
                        <PatternField
                            label="Pattern"
                            mode={ruleDraft.mode}
                            literalText={ruleDraft.literalText}
                            regexText={ruleDraft.regexText}
                            onChange={next => setRuleDraft({...ruleDraft, ...next})}
                        />
                        <div className="actions">
                            <button className="primary" disabled={busy || !activePatternFromDraft(ruleDraft).trim()}>Save</button>
                            <button type="button" onClick={() => setRuleDraft(null)}>Cancel</button>
                        </div>
                    </form>
                </Modal>
            )}

            {deletingRule && (
                <Modal title="Delete matching rule?" close={() => setDeletingRule(null)}>
                    <p>Remove pattern <code>{deletingRule.pattern}</code>?</p>
                    <div className="actions">
                        <button
                            type="button"
                            className="danger"
                            disabled={busy}
                            onClick={() => void act(() => request("rules.regex.delete", {id: deletingRule.id}), "Matching rule deleted").then(ok => { if (ok) setDeletingRule(null); })}
                        >
                            Delete
                        </button>
                        <button type="button" onClick={() => setDeletingRule(null)}>Cancel</button>
                    </div>
                </Modal>
            )}

            {categoryDraft && (
                <Modal
                    title={
                        categoryDraft.id != null
                            ? "Edit category"
                            : categoryDraft.parent_id != null
                                ? "Add subcategory"
                                : "Add category"
                    }
                    close={() => setCategoryDraft(null)}
                >
                    <form
                        onSubmit={event => {
                            event.preventDefault();
                            void saveCategory();
                        }}
                    >
                        {categoryDraft.parent_id != null && (
                            <p className="muted">Parent: <strong>{categoryById.get(categoryDraft.parent_id)?.name ?? "Category"}</strong></p>
                        )}
                        <label>
                            Name
                            <input
                                value={categoryDraft.name}
                                maxLength={120}
                                required
                                disabled={categoryDraft.id != null && categoryDraft.parent_id == null && categoryDraft.name.trim().toLowerCase() === "miscellaneous"}
                                onChange={event => setCategoryDraft({...categoryDraft, name: event.target.value})}
                            />
                        </label>
                        <label>
                            Priority
                            <input
                                type="number"
                                required
                                value={categoryDraft.priority}
                                onChange={event => setCategoryDraft({...categoryDraft, priority: event.target.value})}
                            />
                        </label>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={categoryDraft.useAutoColor}
                                onChange={event => setCategoryDraft({...categoryDraft, useAutoColor: event.target.checked})}
                            />
                            Use automatic palette color
                        </label>
                        {!categoryDraft.useAutoColor && (
                            <label className="color-field">
                                Color
                                <div className="row">
                                    <input
                                        type="color"
                                        aria-label="Category color"
                                        value={categoryDraft.color}
                                        onChange={event => setCategoryDraft({...categoryDraft, color: event.target.value})}
                                    />
                                    <code>{categoryDraft.color}</code>
                                </div>
                            </label>
                        )}
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={categoryDraft.regex_enabled}
                                onChange={event => setCategoryDraft({...categoryDraft, regex_enabled: event.target.checked})}
                            />
                            Enable regex matching
                        </label>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={categoryDraft.is_visible}
                                onChange={event => setCategoryDraft({...categoryDraft, is_visible: event.target.checked})}
                            />
                            Show on calendar
                        </label>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={categoryDraft.in_stats}
                                onChange={event => setCategoryDraft({...categoryDraft, in_stats: event.target.checked})}
                            />
                            Include in stats
                        </label>
                        <div className="actions">
                            <button className="primary" disabled={busy || !categoryDraft.name.trim()}>Save</button>
                            <button type="button" onClick={() => setCategoryDraft(null)}>Cancel</button>
                        </div>
                    </form>
                </Modal>
            )}

            {deletingCategory && (
                <Modal title={`Delete “${deletingCategory.name}”?`} close={() => setDeletingCategory(null)}>
                    <p>
                        This category has {deleteCategoryStats.ruleCount} matching {deleteCategoryStats.ruleCount === 1 ? "rule" : "rules"}
                        {deleteCategoryStats.subCount > 0 ? ` and ${deleteCategoryStats.subCount} subcategor${deleteCategoryStats.subCount === 1 ? "y" : "ies"}` : ""}.
                    </p>
                    <p className="muted">
                        Choose <strong>Delete only category</strong> to keep or promote child items, or <strong>Cascade delete</strong> to delete subcategories and attached rules too.
                    </p>
                    <div className="actions column-actions">
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void act(() => request("rules.category.delete", {id: deletingCategory.id, cascade: false}), "Category deleted").then(ok => { if (ok) setDeletingCategory(null); })}
                        >
                            Delete only category
                        </button>
                        <button
                            type="button"
                            className="danger"
                            disabled={busy}
                            onClick={() => void act(() => request("rules.category.delete", {id: deletingCategory.id, cascade: true}), "Category and rules deleted").then(ok => { if (ok) setDeletingCategory(null); })}
                        >
                            Cascade delete
                        </button>
                        <button type="button" onClick={() => setDeletingCategory(null)}>Cancel</button>
                    </div>
                </Modal>
            )}

            {groupDraft && (
                <Modal title={groupDraft.id != null ? "Edit app group" : "Add app group"} close={() => setGroupDraft(null)}>
                    <form
                        onSubmit={event => {
                            event.preventDefault();
                            void saveGroup();
                        }}
                    >
                        <label>
                            Group name
                            <input
                                value={groupDraft.name}
                                maxLength={120}
                                required
                                placeholder="e.g. Web Browsers"
                                onChange={event => setGroupDraft({...groupDraft, name: event.target.value})}
                            />
                        </label>
                        <PatternField
                            label="Pattern"
                            mode={groupDraft.mode}
                            literalText={groupDraft.literalText}
                            regexText={groupDraft.regexText}
                            onChange={next => setGroupDraft({...groupDraft, ...next})}
                        />
                        <div className="actions">
                            <button className="primary" disabled={busy || !groupDraft.name.trim() || !activePatternFromDraft(groupDraft).trim()}>Save</button>
                            <button type="button" onClick={() => setGroupDraft(null)}>Cancel</button>
                        </div>
                    </form>
                </Modal>
            )}

            {deletingGroup && (
                <Modal title={`Delete “${deletingGroup.name}”?`} close={() => setDeletingGroup(null)}>
                    <p>Remove this app group?</p>
                    <div className="actions">
                        <button
                            type="button"
                            className="danger"
                            disabled={busy}
                            onClick={() => void act(() => request("rules.group.delete", {id: deletingGroup.id}), "App group deleted").then(ok => { if (ok) setDeletingGroup(null); })}
                        >
                            Delete
                        </button>
                        <button type="button" onClick={() => setDeletingGroup(null)}>Cancel</button>
                    </div>
                </Modal>
            )}

            {skippedEdit && (
                <Modal title="Edit skipped pattern" close={() => setSkippedEdit(null)}>
                    <form
                        onSubmit={event => {
                            event.preventDefault();
                            void saveSkippedEdit();
                        }}
                    >
                        <PatternField
                            label="Pattern"
                            mode={skippedEdit.mode}
                            literalText={skippedEdit.literalText}
                            regexText={skippedEdit.regexText}
                            onChange={next => setSkippedEdit({...skippedEdit, ...next})}
                        />
                        <div className="actions">
                            <button className="primary" disabled={busy || !activePatternFromDraft(skippedEdit).trim()}>Save</button>
                            <button type="button" onClick={() => setSkippedEdit(null)}>Cancel</button>
                        </div>
                    </form>
                </Modal>
            )}

            {skippedConfirm && (
                <Modal
                    title={
                        skippedConfirm.kind === "add"
                            ? "Skip matching app?"
                            : skippedConfirm.kind === "clear"
                                ? "Clear all skip patterns?"
                                : "Remove skip pattern?"
                    }
                    close={() => setSkippedConfirm(null)}
                >
                    <div className="confirmation">
                        <p>
                            {skippedConfirm.kind === "add"
                                ? state.sync.readOnly
                                    ? `Skip “${skippedConfirm.pattern}”? This also deletes ${skippedConfirm.count} existing matching logs locally without uploading deletions to the server.`
                                    : `Skip “${skippedConfirm.pattern}”? This also deletes ${skippedConfirm.count} existing matching logs and queues those deletions for sync.`
                                : skippedConfirm.kind === "clear"
                                    ? "Remove all skip patterns? Existing logs will stay saved."
                                    : `Remove skip pattern “${skippedConfirm.row.pattern}”?`}
                        </p>
                        <div className="actions">
                            <button type="button" className="danger" disabled={busy} onClick={() => void commitSkippedConfirm()}>Confirm</button>
                            <button type="button" onClick={() => setSkippedConfirm(null)}>Cancel</button>
                        </div>
                    </div>
                </Modal>
            )}
        </>
    );
}
