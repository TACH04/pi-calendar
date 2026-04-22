/**
 * Google Calendar Extension
 * 
 * This extension provides integration with Google Calendar for scheduling and viewing events.
 * It allows the agent to check upcoming events, create new events, and manage the calendar.
 */

import { StringEnum } from "@mariozechner/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@mariozechner/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { calendarApi } from "./google-calendar-api";

interface CalendarEvent {
	id: string;
	summary: string;
	description?: string;
	calendarId: string;
	calendarName: string;
	start: {
		date?: string;
		dateTime?: string;
		timeZone?: string;
	};
	end: {
		date?: string;
		dateTime?: string;
		timeZone?: string;
	};
	created?: string;
	updated?: string;
}

interface CalendarDetails {
	action: "list" | "create" | "update" | "delete" | "upcoming";
	events: CalendarEvent[];
	error?: string;
}

const CalendarParams = Type.Object({
	action: StringEnum(["list", "create", "update", "delete", "upcoming"] as const),
	summary: Type.Optional(Type.String({ description: "Event summary (for create/update)" })),
	description: Type.Optional(Type.String({ description: "Event description (for create/update)" })),
	start: Type.Optional(Type.String({ description: "Start date/time (for create/update)" })),
	end: Type.Optional(Type.String({ description: "End date/time (for create/update)" })),
	eventId: Type.Optional(Type.String({ description: "Event ID (for delete/update)" })),
	calendarId: Type.Optional(Type.String({ description: "Calendar ID (defaults to 'primary')" })),
	timeZone: Type.Optional(Type.String({ description: "Explicit timezone (e.g. 'America/Los_Angeles'). Defaults to system local time." })),
	maxResults: Type.Optional(Type.Number({ description: "Maximum number of events to return" })),
});

/**
 * Formats a date string to include the weekday, month, day, and time for the LLM's context.
 */
const formatDate = (dateStr: string | undefined): string => {
	if (!dateStr) return "Unknown time";
	try {
		const d = new Date(dateStr);
		if (isNaN(d.getTime())) return dateStr;
		return d.toLocaleDateString('en-US', {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: 'numeric',
			hour12: true
		});
	} catch (e) {
		return dateStr;
	}
};

/**
 * UI component for displaying calendar events
 */
class CalendarListComponent {
	private events: CalendarEvent[];
	private theme: Theme;
	private onClose: () => void;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(events: CalendarEvent[], theme: Theme, onClose: () => void) {
		this.events = events;
		this.theme = theme;
		this.onClose = onClose;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.onClose();
		}
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		const lines: string[] = [];
		const th = this.theme;

		lines.push("");
		const title = th.fg("accent", " Calendar ");
		const headerLine =
			th.fg("borderMuted", "─".repeat(3)) + title + th.fg("borderMuted", "─".repeat(Math.max(0, width - 11)));
		lines.push(truncateToWidth(headerLine, width));
		lines.push("");

		if (this.events.length === 0) {
			lines.push(truncateToWidth(`  ${th.fg("dim", "No events found. Try scheduling something!")}`, width));
		} else {
			const total = this.events.length;
			lines.push(truncateToWidth(`  ${th.fg("muted", `${total} events`)}`, width));
			lines.push("");

			for (const event of this.events) {
				const summary = event.summary || "Untitled Event";
				const startTime = event.start.dateTime || event.start.date || "Unknown time";
				const timeDisplay = th.fg("accent", startTime);
				const calDisplay = event.calendarName !== 'Primary' ? th.fg("muted", ` [${event.calendarName}]`) : "";
				
				lines.push(truncateToWidth(`  ${timeDisplay}${calDisplay} ${th.fg("text", summary)}`, width));
				
				if (event.description) {
					lines.push(truncateToWidth(`    ${th.fg("dim", event.description)}`, width));
				}
				lines.push("");
			}
		}

		lines.push("");
		lines.push(truncateToWidth(`  ${th.fg("dim", "Press Escape to close")}`, width));
		lines.push("");

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

export default function (pi: ExtensionAPI) {
	// In-memory state (reconstructed from session on load)
	let events: CalendarEvent[] = [];
	let nextId = 1;

	const getCalendars = () => {
		const envIds = process.env.CALENDAR_IDS;
		if (envIds) {
			return envIds.split(',').map(item => {
				const [name, id] = item.trim().split(':');
				return id ? { name: name.trim(), id: id.trim() } : { name: name.trim() === 'primary' ? 'Primary' : name.trim(), id: name.trim() };
			});
		}
		return [{ name: 'Primary', id: 'primary' }];
	};

	/**
	 * Reconstruct state from session entries.
	 * Scans tool results for this tool and applies them in order.
	 */
	const reconstructState = async (ctx: ExtensionContext) => {
		try {
			const calendars = getCalendars();
			const allEvents: CalendarEvent[] = [];
			for (const cal of calendars) {
				const calEvents = await calendarApi.getUpcomingEvents(50, cal.id);
				allEvents.push(...calEvents.map(e => ({ ...e, calendarId: cal.id, calendarName: cal.name })));
			}
			events = allEvents.sort((a, b) => {
				const aTime = a.start.dateTime || a.start.date || "";
				const bTime = b.start.dateTime || b.start.date || "";
				return aTime.localeCompare(bTime);
			});
		} catch (e) {
			console.error("Failed to reconstruct state:", e);
		}
	};

	// Reconstruct state on session events
	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	// Register the calendar tool for the LLM
	pi.registerTool({
		name: "calendar",
		label: "Calendar",
		description: `Manage Google Calendar events. [CURRENT LOCAL TIME: ${new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long' }).format(new Date())}]. Actions: list, create (summary, description, start, end, timeZone), update (eventId, summary, description, start, end), delete (eventId), upcoming (maxResults)`,
		parameters: CalendarParams,

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			try {
				switch (params.action) {
					case "list": {
						const calendars = params.calendarId 
							? [{ name: params.calendarId, id: params.calendarId }] 
							: getCalendars();
						const allEvents: CalendarEvent[] = [];
						for (const cal of calendars) {
							// Safety limit of 100 events per calendar to avoid context overflow
							const calEvents = await calendarApi.listEvents(params.start, params.end, cal.id, 100);
							allEvents.push(...calEvents.map(e => ({ ...e, calendarId: cal.id, calendarName: cal.name })));
						}
						
						let resultText = allEvents.length
							? allEvents.map((e) => `[${e.calendarName}] ID: ${e.id}, Summary: ${e.summary}, Start: ${formatDate(e.start.dateTime || e.start.date)}`).join("\n")
							: "No events";
							
						// Truncation guard to prevent context window overflow (max ~8000 chars)
						const MAX_CHARS = 8000;
						if (resultText.length > MAX_CHARS) {
							resultText = resultText.substring(0, MAX_CHARS) + `\n... (truncated, ${allEvents.length} total events found)`;
						}

						return {
							content: [
								{
									type: "text",
									text: resultText,
								},
							],
							details: { action: "list", events: allEvents } as CalendarDetails,
						};
					}

					case "create": {
						if (!params.summary) {
							return {
								content: [{ type: "text", text: "Error: summary required for create" }],
								details: { action: "create", events: [], error: "summary required" } as CalendarDetails,
							};
						}
						
						const calendarId = params.calendarId || 'primary';
						const calendars = getCalendars();
						const calendarName = calendars.find(c => c.id === calendarId)?.name || calendarId;
						
						const newEventData = await calendarApi.createEvent(
							params.summary,
							params.start || new Date().toISOString(),
							params.end || new Date(Date.now() + 3600000).toISOString(),
							params.description,
							calendarId,
							params.timeZone
						);
						
						const newEvent = { 
							...newEventData, 
							calendarId: calendarId,
							calendarName: calendarName
						};
						return {
							content: [{ type: "text", text: `Created event #${newEvent.id} on [${newEvent.calendarName}]: ${newEvent.summary}` }],
							details: { action: "create", events: [newEvent] } as CalendarDetails,
						};
					}
					
					case "update": {
						if (!params.eventId) {
							return {
								content: [{ type: "text", text: "Error: eventId required for update" }],
								details: { action: "update", events: [], error: "eventId required" } as CalendarDetails,
							};
						}

						const calendarId = params.calendarId || 'primary';
						const calendars = getCalendars();
						const calendarName = calendars.find(c => c.id === calendarId)?.name || calendarId;
						
						const updatedEventData = await calendarApi.updateEvent(
							params.eventId,
							calendarId,
							{
								summary: params.summary,
								description: params.description,
								start: params.start,
								end: params.end
							},
							params.timeZone
						);

						const updatedEvent = { 
							...updatedEventData, 
							calendarId: calendarId,
							calendarName: calendarName
						};

						return {
							content: [{ type: "text", text: `Updated event #${updatedEvent.id} on [${updatedEvent.calendarName}]: ${updatedEvent.summary}` }],
							details: { action: "update", events: [updatedEvent] } as CalendarDetails,
						};
					}
					
					case "delete": {
						if (!params.eventId) {
							return {
								content: [{ type: "text", text: "Error: eventId required for delete" }],
								details: { action: "delete", events: [], error: "eventId required" } as CalendarDetails,
							};
						}
						
						const calendarId = params.calendarId || 'primary';
						const calendars = getCalendars();
						const calendarName = calendars.find(c => c.id === calendarId)?.name || calendarId;
						
						await calendarApi.deleteEvent(params.eventId, calendarId);
						return {
							content: [{ type: "text", text: `Deleted event ${params.eventId} from [${calendarName}]` }],
							details: { action: "delete", events: [] } as CalendarDetails,
						};
					}

					case "upcoming": {
						const maxResults = params.maxResults || 10;
						const calendars = getCalendars();
						const allEvents: CalendarEvent[] = [];
						for (const cal of calendars) {
							// Use listEvents when date filters are provided, otherwise getUpcomingEvents
							const calEvents = (params.start || params.end)
								? await calendarApi.listEvents(params.start, params.end, cal.id, maxResults)
								: await calendarApi.getUpcomingEvents(maxResults, cal.id);
							allEvents.push(...calEvents.map(e => ({ ...e, calendarId: cal.id, calendarName: cal.name })));
						}
						
						const sortedEvents = allEvents.sort((a, b) => {
							const aTime = a.start.dateTime || a.start.date || "";
							const bTime = b.start.dateTime || b.start.date || "";
							return aTime.localeCompare(bTime);
						}).slice(0, maxResults);

						// Include dates in output so the model can reason about timing
						const upcomingText = sortedEvents.length
							? sortedEvents.map(e => `${formatDate(e.start.dateTime || e.start.date)} - ${e.summary} [${e.calendarName}]`).join('\n')
							: "No upcoming events";

						return {
							content: [{ type: "text", text: `Upcoming events (${sortedEvents.length}):\n${upcomingText}` }],
							details: { action: "upcoming", events: sortedEvents } as CalendarDetails,
						};
					}

					default:
						return {
							content: [{ type: "text", text: `Unknown action: ${params.action}` }],
							details: {
								action: "list",
								events: [],
								error: `unknown action: ${params.action}`,
							} as CalendarDetails,
						};
				}
			} catch (error: any) {
				// Extract a useful message — Google API errors often bury details in error.errors[]
				const gErrors = error?.errors?.map((e: any) => e.message).join('; ');
				const detail = gErrors || error.message || String(error);
				const hint = `(action=${params.action}, start=${params.start ?? 'none'}, end=${params.end ?? 'none'})`;
				return {
					content: [{ type: "text", text: `Calendar API Error: ${detail} ${hint}` }],
					details: { action: "list", events: [], error: detail } as CalendarDetails,
				};
			}
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("calendar ")) + theme.fg("muted", args.action);
			if (args.summary) text += ` ${theme.fg("dim", `"${args.summary}"`)}`;
			if (args.eventId) text += ` ${theme.fg("accent", `#${args.eventId}`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as CalendarDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			if (details.error) {
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			const eventList = details.events;

			switch (details.action) {
				case "list": {
					if (eventList.length === 0) {
						return new Text(theme.fg("dim", "No events"), 0, 0);
					}
					let listText = theme.fg("muted", `${eventList.length} event(s):`);
					const display = expanded ? eventList : eventList.slice(0, 5);
					for (const e of display) {
						const summary = e.summary || "Untitled";
						const time = e.start.dateTime || e.start.date || "No time";
						const timeDisplay = theme.fg("accent", time);
						const calDisplay = e.calendarName !== 'Primary' ? theme.fg("muted", ` [${e.calendarName}]`) : "";
						listText += `\n${timeDisplay}${calDisplay} ${theme.fg("text", summary)}`;
					}
					if (!expanded && eventList.length > 5) {
						listText += `\n${theme.fg("dim", `... ${eventList.length - 5} more`)}`;
					}
					return new Text(listText, 0, 0);
				}

				case "create": {
					const newEvent = eventList[eventList.length - 1];
					return new Text(
						theme.fg("success", "✓ Created ") +
							theme.fg("accent", `event #${newEvent.id}`) +
							" " +
							theme.fg("muted", newEvent.summary),
						0,
						0,
					);
				}

				case "update": {
					const updated = eventList[0];
					return new Text(
						theme.fg("success", "✓ Updated ") +
							theme.fg("accent", `event #${updated.id}`) +
							" " +
							theme.fg("muted", updated.summary || ""),
						0,
						0,
					);
				}

				case "delete": {
					const text = result.content[0];
					const msg = text?.type === "text" ? text.text : "";
					return new Text(theme.fg("success", "✓ ") + theme.fg("muted", msg), 0, 0);
				}

				case "upcoming":
					return new Text(theme.fg("success", "✓ ") + theme.fg("muted", `Found ${eventList.length} upcoming events`), 0, 0);
			}
		},
	});

	// Register the /calendar command for users
	pi.registerCommand("calendar", {
		description: "Show upcoming calendar events",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/calendar requires interactive mode", "error");
				return;
			}

			try {
				const calendars = getCalendars();
				const allEvents: CalendarEvent[] = [];
				for (const cal of calendars) {
					const calEvents = await calendarApi.getUpcomingEvents(50, cal.id);
					allEvents.push(...calEvents.map(e => ({ ...e, calendarId: cal.id, calendarName: cal.name })));
				}
				events = allEvents.sort((a, b) => {
					const aTime = a.start.dateTime || a.start.date || "";
					const bTime = b.start.dateTime || b.start.date || "";
					return aTime.localeCompare(bTime);
				});
			} catch (e: any) {
				ctx.ui.notify(`Failed to load calendar: ${e.message}`, "error");
				return;
			}

			await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
				return new CalendarListComponent(events, theme, () => done());
			});
		},
	});
}