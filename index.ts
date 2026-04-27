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
import { resolveDateTime, formatToolError, findAvailableSlots } from "./harness-utils";
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_DIR = path.join(__dirname, 'config');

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
    eventId: Type.String({ description: "Event ID to update." }),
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
    eventId: Type.String({ description: "Event ID to delete." }),
    calendarId: Type.Optional(Type.String()),
    notifyAttendees: Type.Optional(Type.Boolean({ description: "Send cancellation emails." })),
    recurrenceScope: Type.Optional(Type.Union([Type.Literal("this"), Type.Literal("all")]))
});

// Secretary Handbook Prompt
const SECRETARY_HANDBOOK = `SECRETARY PROTOCOL:
• On session start: call calendar_info, then calendar_list for today + tomorrow. Report: event count, any conflicts, tight travel windows, or protected blocks at risk. Be concise (one paragraph max).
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

export default function (pi: ExtensionAPI) {
    let sessionBootstrapped = false;

    // Helper to get calendar mapping from API + Preferences
    async function getCalendarMapping() {
        const prefs = await safeReadFile('preferences.json');
        const apiCals = await calendarApi.listCalendars();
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

    let secretaryContext = "";

    async function loadSecretaryContext() {
        const prefs = await safeReadFile('preferences.json');
        const contacts = await safeReadFile('contacts.json');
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

    pi.on("session_start", async (_event, ctx) => {
        await loadSecretaryContext();
        sessionBootstrapped = true;
    });

    pi.on("before_agent_start", async () => {
        if (!secretaryContext) await loadSecretaryContext();
        return { systemPrompt: secretaryContext };
    });

    // 1. Info Tool
    pi.registerTool({
        name: "calendar_info",
        label: "Calendar Info",
        description: `Call this FIRST in any calendar session to load your secretary context: calendars, contacts, locations, and scheduling preferences. Required before any scheduling action.\n\n${SECRETARY_HANDBOOK}`,
        parameters: CalendarInfoParams,
        async execute(_id, _params, _sig, _onUpdate, _ctx) {
            try {
                const prefs = await safeReadFile('preferences.json');
                const contacts = await safeReadFile('contacts.json');
                const locations = await safeReadFile('locations.json');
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
                res += `Buffer: ${prefs.buffer_minutes || 15}min | No meetings: ${prefs.no_meetings_before || '09:00'} - ${prefs.no_meetings_after || '17:00'}\n`;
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
        description: `List or search calendar events. Defaults to the next 7 days across all calendars. Use query for full-text search. ALWAYS use compact date ranges.`,
        parameters: CalendarListParams,
        async execute(_id, params, _sig, _onUpdate, _ctx) {
            try {
                if (params.start) params.start = resolveDateTime(params.start);
                if (params.end) params.end = resolveDateTime(params.end);
                
                const max = params.maxResults || 20;
                let calsToQuery: string[] = [];
                const mapping = await getCalendarMapping();

                if (params.calendarId) {
                    calsToQuery = [params.calendarId];
                } else {
                    calsToQuery = Object.keys(mapping);
                }

                const allEvents: any[] = [];
                for (const calId of calsToQuery) {
                    try {
                        const events = await calendarApi.listEvents(params.start, params.end, calId, max, params.query);
                        events.forEach(e => allEvents.push({ ...e, _calendarName: mapping[calId] || calId, _calendarId: calId }));
                    } catch (e) {
                        console.warn(`Failed fetching ${calId}`);
                    }
                }

                allEvents.sort((a, b) => {
                    const at = a.start?.dateTime || a.start?.date || "";
                    const bt = b.start?.dateTime || b.start?.date || "";
                    return at.localeCompare(bt);
                });

                const limited = allEvents.slice(0, max);
                if (limited.length === 0) {
                    return { 
                        content: [{ type: "text", text: "No events found." }],
                        details: { action: "list", count: 0, events: [] }
                    };
                }

                let text = limited.map(e => {
                    let s = `[${e._calendarName}] ${formatDateForLLM(e.start?.dateTime || e.start?.date)} | ${e.summary || 'Untitled'} | id:${e.id}`;
                    if (e.location) s += ` | Loc: ${e.location}`;
                    if (params.includeDetails && e.description) s += `\n  Desc: ${e.description}`;
                    return s;
                }).join("\n");

                if (allEvents.length > max) text += `\n...and ${allEvents.length - max} more. Use query or narrower dates.`;

                return {
                    content: [{ type: "text", text: text }],
                    details: { action: "list", count: limited.length, events: limited }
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
                params.start = resolveDateTime(params.start);
                params.end = resolveDateTime(params.end);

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
                    const prefs = await safeReadFile('preferences.json');
                    const slots = findAvailableSlots(
                        params.start,
                        params.end,
                        busyBlocks,
                        params.findSlots.durationMinutes || 60,
                        params.findSlots.count || 3,
                        prefs.buffer_minutes || 15,
                        prefs.no_meetings_before || '09:00',
                        prefs.no_meetings_after || '17:00'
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
                params.start = resolveDateTime(params.start);
                params.end = resolveDateTime(params.end);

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

                let text = `✓ Created event: ${res.summary} (ID: ${res.id})\nWhen: ${formatDateForLLM(res.start?.dateTime)}`;
                
                return {
                    content: [{ type: "text", text }],
                    details: { action: "create", event: res }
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
                if (params.start) params.start = resolveDateTime(params.start);
                if (params.end) params.end = resolveDateTime(params.end);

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

                const res = await calendarApi.updateEvent(params.eventId, {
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

                return {
                    content: [{ type: "text", text: `✓ Updated event: ${res.summary} (ID: ${res.id})` }],
                    details: { action: "update", event: res }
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
                await calendarApi.deleteEvent(params.eventId, params.calendarId, params.notifyAttendees, params.recurrenceScope as any);
                return {
                    content: [{ type: "text", text: `✓ Deleted event ${params.eventId}` }],
                    details: { action: "delete" }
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
}