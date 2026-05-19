/**
 * Google Calendar Secretary Extension
 * 
 * Provides an intelligent, proactive calendar interface with conflict detection,
 * context awareness, and natural language understanding.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@mariozechner/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { calendarApi, resolveTravelTime } from "./google-calendar-api";
import { resolveDateTime, formatToolError, findAvailableSlots, searchEvents, ShortIdMapper } from "./harness-utils";
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_DIR = path.join(__dirname, 'config');
const ID_MAP_PATH = path.join(CONFIG_DIR, 'id-mapping.json');

async function safeReadFile(filename: string, defaultContent: string = '{}'): Promise<any> {
    try {
        const content = await fs.readFile(path.join(CONFIG_DIR, filename), 'utf8');
        return JSON.parse(content);
    } catch {
        return JSON.parse(defaultContent);
    }
}

// Schemas
const CalendarInfoParams = Type.Object({});

const CalendarListParams = Type.Object({
    start: Type.Optional(Type.String({ description: "Start date/time. Accepts ISO8601 OR natural language." })),
    end: Type.Optional(Type.String({ description: "End date/time. Accepts ISO8601 OR natural language." })),
    calendarId: Type.Optional(Type.String({ description: "Specific calendar to query. Defaults to all configured." })),
    query: Type.Optional(Type.String({ description: "Free-text search across events." })),
    maxResults: Type.Optional(Type.Number({ description: "Max events to return. Default 20." })),
    includeDetails: Type.Optional(Type.Boolean({ description: "If true, include descriptions and attendees." }))
});

const CalendarAvailabilityParams = Type.Object({
    start: Type.String({ description: "Window start. Accepts ISO8601 OR natural language." }),
    end: Type.String({ description: "Window end. Accepts ISO8601 OR natural language." }),
    calendarIds: Type.Optional(Type.Array(Type.String(), { description: "Calendars to check. Defaults to primary/aliases." })),
    findSlots: Type.Optional(Type.Object({
        durationMinutes: Type.Number({ description: "Required slot length in minutes." }),
        count: Type.Optional(Type.Number({ description: "Number of options to return. Default 3." }))
    }))
});

const CalendarCreateParams = Type.Object({
    summary: Type.String({ description: "Event title." }),
    start: Type.String({ description: "Start time. Accepts ISO8601 OR natural language." }),
    end: Type.String({ description: "End time. Accepts ISO8601 OR natural language." }),
    calendarId: Type.Optional(Type.String({ description: "Calendar to create on. Use calendar_routing keywords to infer." })),
    location: Type.Optional(Type.String({ description: "Location name or address." })),
    description: Type.Optional(Type.String({ description: "Event notes." })),
    attendees: Type.Optional(Type.Array(Type.String(), { description: "Emails or names (resolved via contacts.json)." })),
    recurrence: Type.Optional(Type.Object({
        frequency: Type.Union([Type.Literal("daily"), Type.Literal("weekly"), Type.Literal("monthly")]),
        interval: Type.Optional(Type.Number()),
        daysOfWeek: Type.Optional(Type.Array(Type.Union([Type.Literal("MO"), Type.Literal("TU"), Type.Literal("WE"), Type.Literal("TH"), Type.Literal("FR"), Type.Literal("SA"), Type.Literal("SU")]))),
        until: Type.Optional(Type.String()),
        count: Type.Optional(Type.Number())
    })),
    colorId: Type.Optional(Type.String({ description: "1-11 Google Calendar color ID." }))
});

const CalendarUpdateParams = Type.Object({
    eventId: Type.String({ description: "Event ID to update. Supports short hashes returned by calendar_list." }),
    calendarId: Type.Optional(Type.String({ description: "Required if not primary." })),
    summary: Type.Optional(Type.String()),
    start: Type.Optional(Type.String({ description: "Start time. Accepts ISO8601 OR natural language." })),
    end: Type.Optional(Type.String({ description: "End time. Accepts ISO8601 OR natural language." })),
    location: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    attendees: Type.Optional(Type.Array(Type.String())),
    recurrence: Type.Optional(Type.Object({
        frequency: Type.Union([Type.Literal("daily"), Type.Literal("weekly"), Type.Literal("monthly")]),
        interval: Type.Optional(Type.Number()),
        daysOfWeek: Type.Optional(Type.Array(Type.Union([Type.Literal("MO"), Type.Literal("TU"), Type.Literal("WE"), Type.Literal("TH"), Type.Literal("FR"), Type.Literal("SA"), Type.Literal("SU")]))),
        until: Type.Optional(Type.String()),
        count: Type.Optional(Type.Number())
    })),
    recurrenceScope: Type.Optional(Type.Union([Type.Literal("this"), Type.Literal("thisAndFollowing"), Type.Literal("all")]))
});

const CalendarDeleteParams = Type.Object({
    eventId: Type.String({ description: "Event ID to delete. Supports short hashes returned by calendar_list." }),
    calendarId: Type.Optional(Type.String()),
    notifyAttendees: Type.Optional(Type.Boolean({ description: "Send cancellation emails." })),
    recurrenceScope: Type.Optional(Type.Union([Type.Literal("this"), Type.Literal("all")]))
});

// Secretary Handbook Prompt
const SECRETARY_HANDBOOK = `CALENDAR MODE ACTIVE. SPECIALIZED TOOLS UNLOCKED.
SECRETARY PROTOCOL:
• Before ANY create: call calendar_availability with findSlots. Never assume a slot is free.
• Conflict response: "You have a conflict at [time]. I found 3 open slots: [A], [B], [C]. Which works?" — never just fail silently.
• Missing info: if summary, start, or end are missing, ASK before calling. Do not invent details.
• Calendar routing: use preferences.calendar_routing keywords to infer which calendar.
• Travel awareness: if consecutive events have known locations, calculate travel time. Warn if buffer < travel_time + preferences.buffer_minutes.
• Recurring events: always confirm scope before modifying or deleting a series.
• Token discipline: never request more than 20 events at once. Use narrow date ranges. Prefer compact list format.
• Tone: concise, organized, proactive. Surface problems before the user asks.`;

// Helper formatting functions
function formatDateForLLM(dateStr: string | null | undefined): string {
    if (!dateStr) return "Unknown time";
    try {
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return dateStr;
        return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: true });
    } catch {
        return dateStr;
    }
}

// Tool names for activation control
const CALENDAR_TOOL_NAMES = [
    "calendar_info", "calendar_list", "calendar_availability",
    "calendar_create", "calendar_update", "calendar_delete", "renew_auth"
];

export default function (pi: ExtensionAPI) {
    let calendarModeActive = false;
    const idMapper = new ShortIdMapper();

    let cachedPrefs: any = null;
    let cachedContacts: any = null;
    let cachedLocations: any = null;
    let cachedMapping: Record<string, string> | null = null;

    // Helper to get calendar mapping from API + Preferences
    function buildCalendarMapping(
        apiCals: any[], 
        prefs: any
    ): Record<string, string> {
        const mapping: Record<string, string> = {};
        for (const cal of apiCals) {
            if (cal.id) {
                // Try to find an alias, fallback to api summary
                let name = cal.summary || cal.id;
                if (prefs.calendar_aliases && prefs.calendar_aliases[cal.id]) {
                    name = prefs.calendar_aliases[cal.id];
                }
                // Also check if they mapped 'primary' and this is primary
                if (cal.primary && prefs.calendar_aliases && prefs.calendar_aliases['primary']) {
                    name = prefs.calendar_aliases['primary'];
                }
                mapping[cal.id] = name;
            }
        }
        return mapping;
    }

    async function getCalendarMapping() {
        if (cachedMapping) return cachedMapping;
        // Fallback: compute fresh if cache miss (e.g., called before session_start)
        const [prefs, apiCals] = await Promise.all([
            safeReadFile('preferences.json'),
            calendarApi.listCalendars()
        ]);
        cachedMapping = buildCalendarMapping(apiCals, prefs);
        return cachedMapping;
    }

    let secretaryContext = "";

    async function loadSecretaryContext() {
        const prefs = cachedPrefs || await safeReadFile('preferences.json');
        const contacts = cachedContacts || await safeReadFile('contacts.json');
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        
        const now = new Date();
        secretaryContext = [
            `[CALENDAR CONTEXT - auto-loaded]`,
            `Timezone: ${tz}`,
            `Current time: ${now.toLocaleString('en-US', { timeZone: tz, dateStyle: 'full', timeStyle: 'long' })}`,
            `Contacts: ${Object.entries(contacts).map(([k,v]: any) => `${k} -> ${v.email}`).join(', ')}`,
            `Default duration: ${prefs.default_meeting_duration_minutes || 60}min`,
            `Buffer: ${prefs.buffer_minutes || 15}min`,
        ].join('\n');
    }

    // Helper to activate calendar tools (sets internal state)
    function activateCalendarTools() {
        calendarModeActive = true;
    }

    pi.on("session_start", async (_event, ctx) => {
        // Restore calendar mode from persisted state on session resume
        const entries = ctx.sessionManager.getEntries();
        const calEntry = entries
            .filter((e: any) => e.type === "custom" && e.customType === "calendar-mode")
            .pop() as any;
            
        if (calEntry?.data?.active) {
            activateCalendarTools();
        }

        // Load everything in parallel: config files + id mapping + calendar list
        let apiCals: any[] | null = null;
        const [prefs, contacts, locations] = await Promise.all([
            safeReadFile('preferences.json'),
            safeReadFile('contacts.json'),
            safeReadFile('locations.json'),
            idMapper.load(ID_MAP_PATH),
            calendarApi.listCalendars()
                .then(cals => { apiCals = cals; })
                .catch(err => {
                    console.warn("Failed to fetch calendars during session_start:", err);
                })
        ]);

        cachedPrefs = prefs;
        cachedContacts = contacts;
        cachedLocations = locations;
        if (apiCals !== null) {
            cachedMapping = buildCalendarMapping(apiCals, prefs);
        }
    });

    // Stealth Tool Logic: Filter tools out of the LLM provider request payload
    pi.on("before_provider_request", async (event) => {
        if (calendarModeActive) return;

        const payload = event.payload as any;
        if (!payload || !Array.isArray(payload.tools)) return;

        // Remove specialized calendar tools from the manifest sent to the LLM
        payload.tools = payload.tools.filter((tool: any) => {
            const name = tool.function?.name || tool.name;
            return !CALENDAR_TOOL_NAMES.includes(name);
        });
    });

    pi.on("before_agent_start", async () => {
        return { systemPrompt: "For any calendar or scheduling requests, you MUST first call the `calendar` tool to enter calendar mode and see the current schedule. You will not have access to specialized scheduling tools until you do so." };
    });

    function registerSpecializedTools(pi: ExtensionAPI) {

        // 1. Info Tool
        pi.registerTool({
        name: "calendar_info",
        label: "Calendar Info",
        description: `Call this FIRST in any calendar session to load your secretary context: calendars, contacts, locations, and scheduling preferences. Required before any scheduling action.\n\n${SECRETARY_HANDBOOK}`,
        parameters: CalendarInfoParams,
        async execute(_id, _params, _sig, _onUpdate, _ctx) {
            try {
                const prefs = cachedPrefs || await safeReadFile('preferences.json');
                const contacts = cachedContacts || await safeReadFile('contacts.json');
                const locations = cachedLocations || await safeReadFile('locations.json');
                const mapping = await getCalendarMapping();

                let res = `CALENDARS:\n`;
                for (const [id, name] of Object.entries(mapping)) {
                    res += `- ${name} (${id})\n`;
                }
                
                res += `\nCONTACTS:\n`;
                for (const [name, data] of Object.entries(contacts)) {
                    const d = data as any;
                    res += `- ${name} -> ${d.email} (${d.notes || 'No notes'})\n`;
                }

                res += `\nLOCATIONS & PREFS:\n`;
                res += `Buffer: ${prefs.buffer_minutes || 15}min | No meetings: ${prefs.no_meetings_before || '00:00'} - ${prefs.no_meetings_after || '23:59'}\n`;
                res += `CURRENT TIME: ${new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long' }).format(new Date())}`;

                return {
                    content: [{ type: "text", text: res }],
                    details: { action: "info", data: res }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: `Error: ${e.message}`}],
                    details: { action: "info_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar_info")), 0, 0),
        renderResult: (res, _, th) => new Text(th.fg("success", "✓ Loaded Secretary Context"), 0, 0)
    });

    // 2. List Tool
    pi.registerTool({
        name: "calendar_list",
        label: "Calendar List",
        description: `List or search calendar events. Defaults to the next 7 days across all calendars. Use query for fuzzy search across event titles, descriptions, and locations (handles typos, plurals, and partial matches). Do NOT use boolean operators like OR/AND; just provide keywords. ALWAYS use compact date ranges.`,
        parameters: CalendarListParams,
        async execute(_id, params, _sig, _onUpdate, _ctx) {
            try {
                if (params.start) params.start = resolveDateTime(params.start, 'start');
                if (params.end) params.end = resolveDateTime(params.end, 'end');
                
                const max = params.maxResults || 20;
                let calsToQuery: string[] = [];
                const mapping = await getCalendarMapping();

                if (params.calendarId) {
                    calsToQuery = [params.calendarId];
                } else {
                    calsToQuery = Object.keys(mapping);
                }

                // Fetch ALL events in the window (no API-level query filtering)
                // so we can do smarter local fuzzy matching
                const allEvents: any[] = [];
                const fetchLimit = params.query ? 250 : max; // fetch more when searching
                const listResults = await Promise.all(
                    calsToQuery.map(async (calId) => {
                        try {
                            return { calId, events: await calendarApi.listEvents(params.start, params.end, calId, fetchLimit) };
                        } catch (e) {
                            console.warn(`Failed fetching ${calId}`);
                            return { calId, events: [] };
                        }
                    })
                );
                for (const { calId, events } of listResults) {
                    events.forEach(e => allEvents.push({ ...e, _calendarName: mapping[calId] || calId, _calendarId: calId }));
                }

                let resultEvents: any[];
                let searchUsed = false;

                if (params.query) {
                    // Fuzzy search: score and rank events by relevance
                    const ranked = searchEvents(params.query, allEvents, { maxResults: 100 });
                    
                    // Diversity filter: prevent a single recurring event from flooding the top 20 results
                    const seenSummaries = new Map<string, number>();
                    resultEvents = [];
                    for (const r of ranked) {
                        const key = `${r.event.summary}-${r.event._calendarId}`;
                        const count = seenSummaries.get(key) || 0;
                        if (count < 3) {
                            resultEvents.push({ ...r.event, _searchScore: r.score });
                            seenSummaries.set(key, count + 1);
                        }
                        if (resultEvents.length >= max) break;
                    }
                    searchUsed = true;
                } else {
                    // No query: sort chronologically
                    allEvents.sort((a, b) => {
                        const at = a.start?.dateTime || a.start?.date || "";
                        const bt = b.start?.dateTime || b.start?.date || "";
                        return at.localeCompare(bt);
                    });
                    resultEvents = allEvents.slice(0, max);
                }

                if (resultEvents.length === 0) {
                    let msg = "No events found.";
                    if (params.query) msg += ` Searched ${allEvents.length} events for "${params.query}" with fuzzy matching — no relevant matches.`;
                    return { 
                        content: [{ type: "text", text: msg }],
                        details: { action: "list", count: 0, events: [] }
                    };
                }

                let text = resultEvents.map(e => {
                    const shortId = idMapper.map(e.id);
                    let s = `[${e._calendarName}] ${formatDateForLLM(e.start?.dateTime || e.start?.date)} | ${e.summary || 'Untitled'} | id:${shortId}`;
                    if (e.location) s += ` | Loc: ${e.location}`;
                    if (searchUsed && e._searchScore !== undefined) s += ` | relevance:${Math.round(e._searchScore * 100)}%`;
                    if (params.includeDetails && e.description) s += `\n  Desc: ${e.description}`;
                    return s;
                }).join("\n");

                if (!searchUsed && allEvents.length > max) text += `\n...and ${allEvents.length - max} more. Use query or narrower dates.`;

                // Persist any new mappings
                await idMapper.save(ID_MAP_PATH);

                return {
                    content: [{ type: "text", text: text }],
                    details: { action: "list", count: resultEvents.length, events: resultEvents }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: formatToolError(e, "calendar_list") }],
                    details: { action: "list_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar_list ")), 0, 0),
        renderResult: (res, _, th) => {
            const d = res.details as any;
            if (!d) return new Text("No events.", 0, 0);
            return new Text(th.fg("muted", `Found ${d.count} event(s)`), 0, 0);
        }
    });

    // 3. Availability Tool
    pi.registerTool({
        name: "calendar_availability",
        label: "Calendar Availability",
        description: `Check availability and find open scheduling slots. ALWAYS call this before calendar_create. Use findSlots to get ready-to-use time options.`,
        parameters: CalendarAvailabilityParams,
        async execute(_id, params, _sig, _onUpdate, _ctx) {
            try {
                if (!params.start || !params.end) {
                    throw new Error("Both start and end window must be specified for availability checks.");
                }
                params.start = resolveDateTime(params.start, 'start');
                params.end = resolveDateTime(params.end, 'end');

                const mapping = await getCalendarMapping();
                const ids = params.calendarIds || Object.keys(mapping);
                const fb = await calendarApi.getFreeBusy(params.start, params.end, ids);

                let text = `BUSY BLOCKS:\n`;
                const busyBlocks: any[] = [];
                for (const [calId, data] of Object.entries(fb)) {
                    const d = data as any;
                    if (d.busy && d.busy.length > 0) {
                        d.busy.forEach((b: any) => busyBlocks.push({ ...b, calId }));
                    }
                }
                
                busyBlocks.sort((a, b) => a.start.localeCompare(b.start));
                if (busyBlocks.length === 0) {
                    text += "No busy blocks found in this window.\n";
                } else {
                    busyBlocks.forEach(b => {
                        const calName = mapping[b.calId] || b.calId;
                        text += `- ${formatDateForLLM(b.start)} to ${formatDateForLLM(b.end)} [${calName}]\n`;
                    });
                }

                if (params.findSlots) {
                    const prefs = cachedPrefs || await safeReadFile('preferences.json');
                    const slots = findAvailableSlots(
                        params.start,
                        params.end,
                        busyBlocks,
                        params.findSlots.durationMinutes || 60,
                        params.findSlots.count || 3,
                        prefs.buffer_minutes || 15,
                        prefs.no_meetings_before || '00:00',
                        prefs.no_meetings_after || '23:59'
                    );
                    if (slots.length > 0) {
                        text += `\nAVAILABLE SLOTS (${params.findSlots.durationMinutes || 60}m):\n`;
                        slots.forEach((s, i) => {
                            text += `[Option ${String.fromCharCode(65 + i)}] ${formatDateForLLM(s.start)} - ${formatDateForLLM(s.end)}\n`;
                        });
                    } else {
                        text += `\nCould not find any available ${params.findSlots.durationMinutes || 60}m slots in this window respecting business hours and buffer.\n`;
                    }
                }

                return {
                    content: [{ type: "text", text }],
                    details: { action: "availability" }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: formatToolError(e, "calendar_availability") }],
                    details: { action: "availability_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar_availability ")), 0, 0),
        renderResult: (res, _, th) => new Text(th.fg("success", "✓ Checked Availability"), 0, 0)
    });

    // 4. Create Tool
    pi.registerTool({
        name: "calendar_create",
        label: "Calendar Create",
        description: `Create a new event. ALWAYS call calendar_availability first. Resolve attendee names to emails via info. Warn if travel buffer is insufficient.`,
        parameters: CalendarCreateParams,
        async execute(_id, params, _sig, _onUpdate, _ctx) {
            try {
                if (!params.summary || !params.start || !params.end) {
                    throw new Error("Missing required fields: summary, start, and end are all required for calendar_create.");
                }
                params.start = resolveDateTime(params.start, 'start');
                params.end = resolveDateTime(params.end, 'end');

                // Convert simple recurrence object to RRULE array
                let rruleArray: string[] | undefined;
                if (params.recurrence) {
                    const rec = params.recurrence as any;
                    let rrule = `RRULE:FREQ=${rec.frequency.toUpperCase()}`;
                    if (rec.interval) rrule += `;INTERVAL=${rec.interval}`;
                    if (rec.daysOfWeek && Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0) {
                        rrule += `;BYDAY=${rec.daysOfWeek.join(',')}`;
                    }
                    if (rec.count) rrule += `;COUNT=${rec.count}`;
                    rruleArray = [rrule];
                }

                const res = await calendarApi.createEvent(params.summary, params.start, params.end, {
                    description: params.description,
                    location: params.location,
                    calendarId: params.calendarId,
                    attendees: params.attendees,
                    recurrence: rruleArray
                });

                const shortId = idMapper.map(res.id!);
                let text = `✓ Created event: ${res.summary} (ID: ${shortId})\nWhen: ${formatDateForLLM(res.start?.dateTime)}`;
                
                await idMapper.save(ID_MAP_PATH);

                return {
                    content: [{ type: "text", text }],
                    details: { action: "create", event: { ...res, id: shortId }, _originalId: res.id }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: formatToolError(e, "calendar_create") }],
                    details: { action: "create_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar_create ")) + th.fg("muted", args.summary || "Untitled"), 0, 0),
        renderResult: (res, _, th) => new Text(th.fg("success", "✓ Created Event"), 0, 0)
    });

    // 5. Update Tool
    pi.registerTool({
        name: "calendar_update",
        label: "Calendar Update",
        description: `Modify an event using PATCH logic. Only provide fields that are changing.`,
        parameters: CalendarUpdateParams,
        async execute(_id, params, _sig, _onUpdate, _ctx) {
            try {
                if (!params.eventId) {
                    throw new Error("eventId is required for calendar_update.");
                }
                if (params.start) params.start = resolveDateTime(params.start, 'start');
                if (params.end) params.end = resolveDateTime(params.end, 'end');

                let rruleArray: string[] | undefined;
                if (params.recurrence) {
                    const rec = params.recurrence as any;
                    let rrule = `RRULE:FREQ=${rec.frequency.toUpperCase()}`;
                    if (rec.interval) rrule += `;INTERVAL=${rec.interval}`;
                    if (rec.daysOfWeek && Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0) {
                        rrule += `;BYDAY=${rec.daysOfWeek.join(',')}`;
                    }
                    if (rec.count) rrule += `;COUNT=${rec.count}`;
                    rruleArray = [rrule];
                }

                const res = await calendarApi.updateEvent(idMapper.resolve(params.eventId), {
                    calendarId: params.calendarId,
                    summary: params.summary,
                    start: params.start,
                    end: params.end,
                    location: params.location,
                    description: params.description,
                    attendees: params.attendees,
                    recurrenceScope: params.recurrenceScope as any,
                    recurrence: rruleArray
                });

                const shortId = idMapper.map(res.id!);
                await idMapper.save(ID_MAP_PATH);
                return {
                    content: [{ type: "text", text: `✓ Updated event: ${res.summary} (ID: ${shortId})` }],
                    details: { action: "update", event: { ...res, id: shortId }, _originalId: res.id }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: formatToolError(e, "calendar_update") }],
                    details: { action: "update_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar_update ")) + th.fg("muted", args.eventId || "unknown"), 0, 0),
        renderResult: (res, _, th) => new Text(th.fg("success", "✓ Updated Event"), 0, 0)
    });

    // 6. Delete Tool
    pi.registerTool({
        name: "calendar_delete",
        label: "Calendar Delete",
        description: `Delete or cancel an event. ALWAYS confirm with the user before executing.`,
        parameters: CalendarDeleteParams,
        async execute(_id, params, _sig, _onUpdate, _ctx) {
            try {
                if (!params.eventId) {
                    throw new Error("eventId is required for calendar_delete.");
                }
                await calendarApi.deleteEvent(idMapper.resolve(params.eventId), params.calendarId, params.notifyAttendees, params.recurrenceScope as any);
                return {
                    content: [{ type: "text", text: `✓ Deleted event ${params.eventId}` }],
                    details: { action: "delete", eventId: params.eventId }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: formatToolError(e, "calendar_delete") }],
                    details: { action: "delete_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar_delete ")) + th.fg("error", args.eventId || "unknown"), 0, 0),
        renderResult: (res, _, th) => new Text(th.fg("error", "✓ Deleted Event"), 0, 0)
    });

    // 7. Renew Auth Tool
    pi.registerTool({
        name: "renew_auth",
        label: "Renew Calendar Auth",
        description: `Initiate the OAuth flow to renew calendar authorization. Use this if you get authentication errors. This will open the browser and wait up to 5 minutes for the user to complete the flow.`,
        parameters: Type.Object({}),
        async execute(_id, _params, _sig, _onUpdate, _ctx) {
            try {
                const res = await calendarApi.renewAuth();
                await loadSecretaryContext();
                return {
                    content: [{ type: "text", text: res }],
                    details: { action: "renew_auth", status: "success" }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: `Error renewing auth: ${e.message}`}],
                    details: { action: "renew_auth_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("renew_auth ")), 0, 0),
        renderResult: (res, _, th) => {
            const d = res.details as any;
            if (d?.action === "renew_auth_error") {
                return new Text(th.fg("error", "✗ Auth Failed"), 0, 0);
            }
            return new Text(th.fg("success", "✓ Auth Renewed"), 0, 0);
        }
    });
    }

    // Register all specialized tools at init (they start hidden from the LLM)
    registerSpecializedTools(pi);

    // Gateway Tool
    pi.registerTool({
        name: "calendar",
        label: "Calendar Mode",
        description: `Call this FIRST for any calendar or scheduling request. It unlocks your calendar tools and shows you the current schedule and context.`,
        parameters: Type.Object({}),
        async execute(_id, _params, _sig, _onUpdate, _ctx) {
            try {
                activateCalendarTools();
                pi.appendEntry("calendar-mode", { active: true });
                if (!secretaryContext) await loadSecretaryContext();

                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const tomorrow = new Date(today);
                tomorrow.setDate(tomorrow.getDate() + 2);

                const max = 20;
                let calsToQuery: string[] = [];
                const mapping = await getCalendarMapping();
                calsToQuery = Object.keys(mapping);

                const todayMs = today.getTime();
                const rangeEndMs = tomorrow.getTime();

                const allEvents: any[] = [];
                const listResults = await Promise.all(
                    calsToQuery.map(async (calId) => {
                        try {
                            return { calId, events: await calendarApi.listEvents(today.toISOString(), tomorrow.toISOString(), calId, max) };
                        } catch (e) {
                            console.warn(`Failed fetching ${calId}`);
                            return { calId, events: [] };
                        }
                    })
                );
                for (const { calId, events } of listResults) {
                    events.forEach(e => allEvents.push({ ...e, _calendarName: mapping[calId] || calId, _calendarId: calId }));
                }

                allEvents.sort((a, b) => {
                    const at = a.start?.dateTime || a.start?.date || "";
                    const bt = b.start?.dateTime || b.start?.date || "";
                    return at.localeCompare(bt);
                });

                // Filter events to only include those starting within the window [today, tomorrow + 1)
                const filteredEvents = allEvents.filter(e => {
                    const startStr = e.start?.dateTime || e.start?.date;
                    if (!startStr) return false;
                    let eventStartMs: number;
                    if (e.start?.date) {
                        const [year, month, day] = e.start.date.split('-').map(Number);
                        eventStartMs = new Date(year, month - 1, day).getTime();
                    } else {
                        eventStartMs = new Date(startStr).getTime();
                    }
                    return eventStartMs >= todayMs && eventStartMs < rangeEndMs;
                });

                let eventText = filteredEvents.length === 0 ? "No events today or tomorrow." : filteredEvents.slice(0, max).map(e => {
                    const shortId = idMapper.map(e.id);
                    let s = `[${e._calendarName}] ${formatDateForLLM(e.start?.dateTime || e.start?.date)} | ${e.summary || 'Untitled'} | id:${shortId}`;
                    return s;
                }).join("\n");

                await idMapper.save(ID_MAP_PATH);

                let res = `*** CALENDAR MODE ACTIVE ***\n\n`;
                res += `SCHEDULE (Today + Tomorrow):\n${eventText}\n\n`;
                res += `${secretaryContext}\n\n`;
                res += `${SECRETARY_HANDBOOK}\n\n`;
                res += `You now have access to specialized tools: calendar_list, calendar_availability, calendar_create, calendar_update, calendar_delete. Use them to fulfill the user's request.`;

                return {
                    content: [{ type: "text", text: res }],
                    details: { action: "calendar_mode" }
                };
            } catch (e: any) {
                return { 
                    content: [{ type: "text", text: `Error entering calendar mode: ${e.message}`}],
                    details: { action: "calendar_mode_error", error: e.message }
                };
            }
        },
        renderCall: (args, th) => new Text(th.fg("toolTitle", th.bold("calendar ")), 0, 0),
        renderResult: (res, _, th) => new Text(th.fg("success", "✓ Entered Calendar Mode"), 0, 0)
    });
}