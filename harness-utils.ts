import * as chrono from 'chrono-node';

/**
 * Resolves a natural language date or ISO8601 string into a fully qualified
 * RFC3339 string (with local timezone offset), suitable for Google Calendar.
 */
export function resolveDateTime(input: string, mode: 'start' | 'end' = 'start'): string {
    if (!input) return input;
    
    // Parse using Chrono. Reference date is "now".
    // forwardDate: true pushes ambiguous "Friday" to the NEXT Friday.
    const results = chrono.parse(input, new Date(), { forwardDate: true });
    
    // If chrono couldn't parse it, return the raw input and let the API reject it.
    if (results.length === 0) return input;

    const result = results[0];
    const parsed = result.start.date();
    
    // If the hour was not specifically mentioned, adjust based on mode.
    if (!result.start.isCertain('hour')) {
        if (mode === 'start') {
            parsed.setHours(0, 0, 0, 0);
        } else {
            parsed.setHours(23, 59, 59, 999);
        }
    }

    // We must return a strict ISO8601 string WITH offset.
    // e.g. "2026-04-28T14:00:00-07:00"
    
    // Get the local timezone of the system
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    
    // Use Intl.DateTimeFormat to get components in the target timezone reliably.
    const formatter = new Intl.DateTimeFormat('en-US', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false, timeZone: localTz
    });

    const p = formatter.formatToParts(parsed).reduce((acc, part) => {
        acc[part.type] = part.value;
        return acc;
    }, {} as Record<string, string>);

    // Handle the case where hour might be '24' (rare but possible in some environments)
    if (p.hour === '24') p.hour = '00';

    const localString = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
    
    // Calculate the offset
    const offsetString = getOffsetString(parsed, localTz);
    
    return `${localString}${offsetString}`;
}

function getOffsetString(date: Date, timeZone: string): string {
    // We use Intl.DateTimeFormat to extract the offset
    // This handles Daylight Saving Time correctly for the given date!
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZoneName: 'shortOffset',
        timeZone
    }).formatToParts(date);
    
    const tzPart = parts.find(p => p.type === 'timeZoneName');
    if (!tzPart || tzPart.value === 'GMT') return 'Z';
    
    // Output looks like "GMT-7" or "GMT+02:00"
    let offset = tzPart.value.replace('GMT', '');
    if (!offset.includes(':')) {
        // e.g. "-7" -> "-07:00"
        const sign = offset[0];
        const num = offset.slice(1).padStart(2, '0');
        offset = `${sign}${num}:00`;
    }
    return offset;
}

// ============================================================
// FUZZY SEARCH ENGINE
// ============================================================

/**
 * Normalize text for comparison: lowercase, strip possessives,
 * collapse whitespace, remove most punctuation.
 */
function normalize(text: string): string {
    return text
        .toLowerCase()
        .replace(/[''\u2019]s\b/g, 's')   // "seth's" → "seths"
        .replace(/[''\u2019]/g, '')         // remaining apostrophes
        .replace(/[^\w\s]/g, ' ')           // punctuation → space
        .replace(/\s+/g, ' ')              // collapse whitespace
        .trim();
}

const STOP_WORDS = new Set(['or', 'and', 'the', 'for', 'with', 'from', 'but', 'that', 'this', 'in', 'on', 'at', 'to', 'of']);

/**
 * Extract meaningful tokens from normalized text.
 * Filters out very short tokens (length 1) and common stopwords.
 */
function tokenize(text: string): string[] {
    return normalize(text).split(' ').filter(t => t.length > 1 && !STOP_WORDS.has(t));
}

/**
 * Compute Levenshtein edit distance between two strings.
 * Used for typo tolerance.
 */
function editDistance(a: string, b: string): number {
    const m = a.length, n = b.length;
    // Quick bailout for very different lengths
    if (Math.abs(m - n) > Math.max(m, n) * 0.6) return Math.max(m, n);
    
    const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
    for (let i = 1; i <= m; i++) {
        let prev = dp[0];
        dp[0] = i;
        for (let j = 1; j <= n; j++) {
            const temp = dp[j];
            dp[j] = a[i - 1] === b[j - 1]
                ? prev
                : 1 + Math.min(prev, dp[j], dp[j - 1]);
            prev = temp;
        }
    }
    return dp[n];
}

/**
 * Compute a similarity score (0-1) between a single query token and a target token.
 * Combines exact match, prefix match, substring containment, and edit distance.
 */
function tokenSimilarity(queryToken: string, targetToken: string): number {
    if (queryToken === targetToken) return 1.0;
    
    // Prefix match: "clos" matches "closing"
    if (targetToken.startsWith(queryToken) || queryToken.startsWith(targetToken)) {
        const shorter = Math.min(queryToken.length, targetToken.length);
        const longer = Math.max(queryToken.length, targetToken.length);
        return 0.7 + 0.3 * (shorter / longer);
    }
    
    // Substring containment: "shift" in "nightshift"
    if (targetToken.includes(queryToken) || queryToken.includes(targetToken)) {
        const shorter = Math.min(queryToken.length, targetToken.length);
        const longer = Math.max(queryToken.length, targetToken.length);
        return 0.5 + 0.2 * (shorter / longer);
    }
    
    // Edit distance for typo tolerance
    const maxLen = Math.max(queryToken.length, targetToken.length);
    if (maxLen === 0) return 0;
    const dist = editDistance(queryToken, targetToken);
    const ratio = 1 - dist / maxLen;
    
    // Only consider edit-distance matches above a threshold
    if (ratio >= 0.6) return ratio * 0.7;
    
    return 0;
}

/**
 * Score how well a query matches an event, searching across summary,
 * description, and location. Returns 0 (no match) to 1 (perfect match).
 */
export function fuzzyScore(query: string, event: { summary?: string; description?: string; location?: string }): number {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) return 0;
    
    // Build the searchable text from event fields, weighted by importance
    const fields: { text: string; weight: number }[] = [
        { text: event.summary || '', weight: 1.0 },
        { text: event.location || '', weight: 0.6 },
        { text: event.description || '', weight: 0.4 },
    ];
    
    // Also check the full normalized query as a substring of the full title
    // This catches cases like "seths birthday" matching "Seth's Birthday"
    const normQuery = normalize(query);
    const normSummary = normalize(event.summary || '');
    
    // Full-string containment bonus
    let fullMatchBonus = 0;
    if (normSummary === normQuery) {
        fullMatchBonus = 1.0;
    } else if (normSummary && (normSummary.includes(normQuery) || normQuery.includes(normSummary))) {
        const shorter = Math.min(normQuery.length, normSummary.length);
        const longer = Math.max(normQuery.length, normSummary.length);
        fullMatchBonus = 0.6 + 0.3 * (shorter / longer);
    }
    
    // Token-level scoring: for each query token, find its best match across all fields
    let tokenScoreSum = 0;
    for (const qt of queryTokens) {
        let bestTokenScore = 0;
        
        for (const field of fields) {
            const fieldTokens = tokenize(field.text);
            for (const ft of fieldTokens) {
                const sim = tokenSimilarity(qt, ft) * field.weight;
                if (sim > bestTokenScore) bestTokenScore = sim;
            }
        }
        tokenScoreSum += bestTokenScore;
    }
    
    const avgTokenScore = tokenScoreSum / queryTokens.length;
    
    // Combine: weighted average of token score and full-match bonus
    const finalScore = Math.max(avgTokenScore, fullMatchBonus);
    
    return Math.min(1, finalScore);
}

/**
 * Search and rank events by relevance to a query.
 * Returns events with score >= threshold, sorted by score descending.
 */
export function searchEvents(
    query: string,
    events: any[],
    options: { threshold?: number; maxResults?: number } = {}
): { event: any; score: number }[] {
    const threshold = options.threshold ?? 0.3;
    const maxResults = options.maxResults ?? 20;
    
    const scored = events
        .map(event => ({
            event,
            score: fuzzyScore(query, event)
        }))
        .filter(r => r.score >= threshold)
        .sort((a, b) => b.score - a.score)
        .slice(0, maxResults);
    
    return scored;
}

// ============================================================
// ERROR FORMATTING
// ============================================================

const EXAMPLES: Record<string, string> = {
    calendar_availability: `{"start": "tomorrow 2pm", "end": "tomorrow 3pm", "findSlots": {"durationMinutes": 60}}`,
    calendar_create: `{"summary": "Check-in", "start": "next Thursday noon", "end": "next Thursday 1pm", "attendees": ["jake"]}`,
    calendar_update: `{"eventId": "abc123xyz", "start": "tomorrow 3pm", "end": "tomorrow 4pm"}`,
    calendar_list: `{"start": "today", "end": "next week"}`
};

/**
 * Formats API errors into actionable hints for the LLM.
 */
export function formatToolError(e: any, toolName: string): string {
    const status = e?.response?.status;
    const detail = e?.response?.data?.error?.message || e.message || 'Unknown error';
    
    let hint = '';
    if (status === 400) {
        if (/dateTime|time/i.test(detail)) {
            hint = '\nHINT: Ensure start/end dates are valid. You can use natural language like "tomorrow 2pm" or "Friday at noon".';
        } else if (/calendar/i.test(detail)) {
            hint = '\nHINT: The calendarId may be invalid. Call calendar_info to see available calendars.';
        } else {
            hint = '\nHINT: Check your parameter formats.';
        }
    } else if (status === 404) {
        hint = '\nHINT: Event or calendar not found. Verify the ID with calendar_list.';
    } else if (status === 401 || status === 403) {
        hint = '\nHINT: Authentication issue. Token may need refresh.';
    }

    const example = EXAMPLES[toolName] ? `\nEXAMPLE CORRECT CALL:\n${EXAMPLES[toolName]}` : '';
    
    return `Error (${status || 'API Error'}): ${detail}${hint}${example}`;
}

// ============================================================
// SLOT FINDER
// ============================================================

export function findAvailableSlots(
    start: string, 
    end: string, 
    busyBlocks: {start: string, end: string}[], 
    durationMinutes: number, 
    count: number = 3,
    bufferMinutes: number = 0,
    noMeetingsBefore: string = '09:00',
    noMeetingsAfter: string = '17:00'
): {start: string, end: string}[] {
    const startMs = new Date(start).getTime();
    const endMs = new Date(end).getTime();
    const durationMs = durationMinutes * 60000;
    const bufferMs = bufferMinutes * 60000;
    
    const mergedBusy = [...busyBlocks]
        .map(b => ({ s: new Date(b.start).getTime() - bufferMs, e: new Date(b.end).getTime() + bufferMs }))
        .sort((a, b) => a.s - b.s)
        .reduce((acc, curr) => {
            if (acc.length === 0) return [curr];
            const last = acc[acc.length - 1];
            if (curr.s <= last.e) last.e = Math.max(last.e, curr.e);
            else acc.push(curr);
            return acc;
        }, [] as {s: number, e: number}[]);

    const availableSlots: {start: string, end: string}[] = [];
    
    let currentMs = startMs;
    currentMs = Math.ceil(currentMs / 900000) * 900000;
    
    while (currentMs + durationMs <= endMs && availableSlots.length < count) {
        const slotEndMs = currentMs + durationMs;
        
        const d = new Date(currentMs);
        const timeStr = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
        const endD = new Date(slotEndMs);
        const endTimeStr = `${endD.getHours().toString().padStart(2, '0')}:${endD.getMinutes().toString().padStart(2, '0')}`;
        
        if (timeStr >= noMeetingsBefore && endTimeStr <= noMeetingsAfter) {
            const hasConflict = mergedBusy.some(b => 
                (currentMs < b.e && slotEndMs > b.s)
            );
            
            if (!hasConflict) {
                availableSlots.push({
                    start: new Date(currentMs).toISOString(),
                    end: new Date(slotEndMs).toISOString()
                });
                currentMs = slotEndMs;
                continue;
            }
        }
        currentMs += 900000;
    }
    
    return availableSlots;
}

import crypto from 'crypto';
import fs from 'fs/promises';

/**
 * Maps long Google Calendar IDs to short, stable 10-character SHA-256 hashes.
 * Maintains bidirectional mapping for reversal and supports persistence.
 */
export class ShortIdMapper {
    private shortToLong = new Map<string, string>();
    private longToShort = new Map<string, string>();

    /**
     * Loads existing mappings from a JSON file.
     */
    async load(filePath: string): Promise<void> {
        try {
            const content = await fs.readFile(filePath, 'utf8');
            const data = JSON.parse(content);
            for (const [short, long] of Object.entries(data)) {
                this.shortToLong.set(short, long as string);
                this.longToShort.set(long as string, short);
            }
        } catch (e) {
            // File not found or invalid JSON is fine; we start with an empty map.
        }
    }

    /**
     * Saves current mappings to a JSON file.
     */
    async save(filePath: string): Promise<void> {
        const obj = Object.fromEntries(this.shortToLong.entries());
        await fs.writeFile(filePath, JSON.stringify(obj, null, 2));
    }

    /**
     * Returns a short ID for a given long ID. 
     * Uses SHA-256 for full determinism.
     */
    map(longId: string): string {
        if (!longId) return longId;
        
        // Return existing mapping if found
        const existingShortId = this.longToShort.get(longId);
        if (existingShortId) {
            return existingShortId;
        }
        
        const fullHash = crypto
            .createHash('sha256')
            .update(longId)
            .digest('hex');

        let shortId = '';
        
        // 1. Zero-latency strategy: Try different 10-character slices from the same 64-character hash.
        // This handles collisions without redundant crypto calls.
        for (let i = 0; i < 6; i++) {
            const candidate = fullHash.substring(i * 10, (i + 1) * 10);
            const owner = this.shortToLong.get(candidate);
            if (!owner || owner === longId) {
                shortId = candidate;
                break;
            }
        }

        // 2. Fallback: If 6 slices fail (statistically impossible but for completeness), 
        // use salted hashing until a unique ID is found.
        if (!shortId) {
            let salt = 1;
            while (true) {
                const candidate = crypto
                    .createHash('sha256')
                    .update(`${longId}-${salt}`)
                    .digest('hex')
                    .substring(0, 10);
                
                const owner = this.shortToLong.get(candidate);
                if (!owner || owner === longId) {
                    shortId = candidate;
                    break;
                }
                salt++;
            }
        }

        this.shortToLong.set(shortId, longId);
        this.longToShort.set(longId, shortId);
        return shortId;
    }

    /**
     * Resolves a short ID back to its original long ID.
     * Returns the input if no mapping exists.
     */
    resolve(shortId: string): string {
        const cleanId = shortId.replace(/^id:/i, '');
        return this.shortToLong.get(cleanId) || shortId;
    }
}
