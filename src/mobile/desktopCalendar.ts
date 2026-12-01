import type {MobileAppRules, MobileLog, Settings} from "./api";
import {clipLog, logKey, type Block} from "./model";

type CategoryMeta = {name: string; color: string | null; visible: boolean};
type Rule = {pattern: string; category: string};
export type DesktopCalendarProfile = {
    settings: Pick<Settings, "day_start_hour" | "min_log_duration" | "max_attach_distance" | "lookahead_window" | "min_timeblock_duration">;
    categories: CategoryMeta[];
    rules: Rule[];
    skipped: string[];
};

export type CompiledCalendarRules = {
    settings: DesktopCalendarProfile["settings"];
    categories: Map<string, CategoryMeta>;
    categoryFor: (log: MobileLog) => string | null;
    resolveAppGroup: (title: string) => string;
};

const POSIX_RANGES: Readonly<Record<string, string>> = {
    alnum: "A-Za-z0-9", alpha: "A-Za-z", ascii: "\\x00-\\x7F", blank: " \\t", cntrl: "\\x00-\\x1F\\x7F",
    digit: "0-9", graph: "\\x21-\\x7E", lower: "a-z", print: "\\x20-\\x7E",
    punct: "\\x21-\\x2F\\x3A-\\x40\\x5B-\\x60\\x7B-\\x7E", space: " \\t\\r\\n\\x0B\\x0C",
    upper: "A-Z", word: "A-Za-z0-9_", xdigit: "A-Fa-f0-9",
};

export function compilePattern(pattern: string): RegExp | null {
    if (!pattern.trim()) return null;
    if (/\[:\^/.test(pattern)) return null;
    const translated = pattern
        .replace(/\[:([a-z]+):]/g, (match, name: string) => POSIX_RANGES[name] ?? match)
        .replace(/(?<!\\)\(\?P?<[^=!>][^>]*>/g, "(?:")
        .replace(/(?<!\\)\\x\{([0-9a-fA-F]+)\}/g, (_match, hex) => `\\u{${hex}}`)
        .replace(/(?<!\\)\\A/g, "^")
        .replace(/(?<!\\)\\z/g, "(?![\\s\\S])");
    const inline = translated.match(/^(?:\(\?([imsxUu]+)\))+/);
    if (inline?.[0].includes("x")) return null;
    const source = inline ? translated.slice(inline[0].length) : translated;
    const rawFlags = inline ? inline[0].replace(/[^ims]/g, "") : "";
    const flags = [...new Set(rawFlags)].join("");
    try {
        return new RegExp(source, `${flags}u`);
    } catch {
        return null;
    }
}

export function unsupportedMobilePatterns(rules: MobileAppRules): string[] {
    const patterns = [...rules.regexes, ...rules.appGroups, ...rules.skippedApps].map(row => row.pattern);
    return [...new Set([...(rules.unsupportedPatterns ?? []), ...patterns.filter(pattern => compilePattern(pattern) === null)])];
}

export function textColorFor(bgColor: string | null | undefined): string {
    if (!bgColor || !/^#[0-9a-f]{6}$/i.test(bgColor.trim())) return "#ffffff";
    const hex = bgColor.trim().slice(1);
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.62 ? "#111318" : "#ffffff";
}

function logCandidates(log: MobileLog): string[] {
    const candidates: string[] = [];
    for (const value of [log.app_name, log.app_label, log.package_name]) {
        if (typeof value === "string" && value.length > 0 && !candidates.includes(value)) {
            candidates.push(value);
        }
    }
    if (candidates.length === 0) candidates.push("");
    return candidates;
}

export function createDesktopCalendar(profile: DesktopCalendarProfile): CompiledCalendarRules {
    const categories = new Map(profile.categories.map(category => [category.name, category]));
    const rules = profile.rules
        .map(rule => ({category: rule.category, regex: compilePattern(rule.pattern)}))
        .filter((rule): rule is {category: string; regex: RegExp} => rule.regex !== null);
    const skipped = profile.skipped.map(compilePattern).filter((regex): regex is RegExp => regex !== null);
    const categoryByTitle = new Map<string, string | null>();
    const categoryFor = (log: MobileLog) => {
        const title = log.app_name;
        const cached = categoryByTitle.get(title);
        if (cached !== undefined) return cached;
        const category = skipped.some(regex => regex.test(title))
            ? null
            : rules.find(rule => rule.regex.test(title))?.category ?? "Miscellaneous";
        categoryByTitle.set(title, category);
        return category;
    };
    return {settings: profile.settings, categories, categoryFor, resolveAppGroup: (title: string) => title};
}

export function createCalendarFromAppRules(
    rules: MobileAppRules,
    settings: DesktopCalendarProfile["settings"],
): CompiledCalendarRules {
    const byId = new Map(rules.categories.map(cat => [cat.id, cat]));
    const categories = new Map<string, CategoryMeta>();
    for (const cat of rules.categories) {
        if (cat.parent_id != null) continue;
        categories.set(cat.name, {name: cat.name, color: cat.color, visible: cat.is_visible});
    }

    // Subcategories compete inside their parent's priority slot ahead of the parent's own rules.
    const orderedRules = rules.regexes
        .map((rule, index) => {
            const cat = byId.get(rule.category_id);
            if (!cat) return null;
            const parent = cat.parent_id != null ? byId.get(cat.parent_id) : undefined;
            if (cat.parent_id != null && !parent) return null;
            const compiled = compilePattern(rule.pattern);
            if (!compiled) return null;
            return {
                topPriority: parent ? parent.priority : cat.priority,
                isParentRule: parent ? 0 : 1,
                ownPriority: parent ? cat.priority : 0,
                index,
                category: parent ? parent.name : cat.name,
                regex: compiled,
            };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) =>
            b.topPriority - a.topPriority
            || a.isParentRule - b.isParentRule
            || b.ownPriority - a.ownPriority
            || a.index - b.index
        );

    const skipped = rules.skippedApps
        .map(item => compilePattern(item.pattern))
        .filter((regex): regex is RegExp => regex !== null);

    const groupMatchers = [...rules.appGroups]
        .map(group => {
            const regex = compilePattern(group.pattern);
            if (!regex) return null;
            const specificity = (group.pattern.match(/[A-Za-z0-9]/g) ?? []).length;
            return {id: group.id, name: group.name, regex, specificity};
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) => b.specificity - a.specificity || a.id - b.id);

    const categoryCache = new Map<string, string | null>();
    const categoryFor = (log: MobileLog) => {
        const key = `${log.app_name}\0${log.app_label ?? ""}\0${log.package_name}`;
        const cached = categoryCache.get(key);
        if (cached !== undefined) return cached;
        const candidates = logCandidates(log);
        const isSkipped = skipped.some(regex => candidates.some(text => regex.test(text)));
        const category = isSkipped
            ? null
            : orderedRules.find(rule => candidates.some(text => rule.regex.test(text)))?.category ?? "Miscellaneous";
        categoryCache.set(key, category);
        return category;
    };

    const groupCache = new Map<string, string>();
    const resolveAppGroup = (title: string) => {
        const cached = groupCache.get(title);
        if (cached !== undefined) return cached;
        const matched = groupMatchers.find(group => group.regex.test(title))?.name ?? title;
        groupCache.set(title, matched);
        return matched;
    };

    return {settings, categories, categoryFor, resolveAppGroup};
}

// The desktop calendar seeds overlapping runs, attaches nearby short logs
// without stretching the run, and then joins runs of the same category.
export function desktopCalendarBlocks(logs: MobileLog[], start: number, end: number, calendar: CompiledCalendarRules): Block[] {
    const {settings, categories, categoryFor} = calendar;
    const ordered = logs.map(log => clipLog(log, start, end)).filter(log => log.duration > 0)
        .sort((a, b) => a.start_timestamp - b.start_timestamp || a.id - b.id);
    const seeds: Block[] = [];
    const byCategory = new Map<string, Block[]>();
    const shortLogs: {log: MobileLog; category: string}[] = [];
    for (const log of ordered) {
        const category = categoryFor(log);
        if (category === null) continue;
        if (log.duration < settings.min_log_duration) {
            shortLogs.push({log, category});
            continue;
        }
        const previous = seeds[seeds.length - 1];
        if (previous?.title === category && log.start_timestamp <= previous.end) {
            previous.end = Math.max(previous.end, log.end_timestamp!);
            previous.logs.push(log);
            previous.activeSeconds += log.duration;
            continue;
        }
        const block = {id: logKey(log), title: category, packageName: category, start: log.start_timestamp,
            end: log.end_timestamp!, activeSeconds: log.duration, logs: [log]};
        seeds.push(block);
        const matching = byCategory.get(category);
        if (matching) matching.push(block);
        else byCategory.set(category, [block]);
    }
    for (const {log, category} of shortLogs) {
        let best: Block | undefined;
        let distance = settings.max_attach_distance * 1000 + 1;
        for (const block of byCategory.get(category) ?? []) {
            if (block.start - log.start_timestamp >= distance) break;
            const gap = Math.max(0, block.start - log.start_timestamp, log.start_timestamp - block.end);
            if (gap < distance) {
                best = block;
                distance = gap;
                if (gap === 0) break;
            }
        }
        if (best) {
            best.logs.push(log);
            best.activeSeconds += log.duration;
        }
    }
    const merged: Block[] = [];
    const latest = new Map<string, Block>();
    for (const block of seeds) {
        const prior = latest.get(block.title);
        if (prior && block.start - prior.end <= settings.lookahead_window * 1000) {
            prior.end = Math.max(prior.end, block.end);
            prior.activeSeconds += block.activeSeconds;
            for (const log of block.logs) prior.logs.push(log);
        } else {
            merged.push(block);
            latest.set(block.title, block);
        }
    }
    return merged.filter(block => block.activeSeconds >= settings.min_timeblock_duration && categories.get(block.title)?.visible !== false);
}
