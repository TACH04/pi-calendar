import * as chrono from 'chrono-node';

/**
 * Resolves a natural language date or ISO8601 string into a fully qualified
 * RFC3339 string (with local timezone offset), suitable for Google Calendar.
 */
export function resolveDateTime(input: string): string {
    if (!input) return input;
    
    // Parse using Chrono. Reference date is "now".
    // forwardDate: true pushes ambiguous "Friday" to the NEXT Friday.
    const parsed = chrono.parseDate(input, new Date(), { forwardDate: true });
    
    // If chrono couldn't parse it, return the raw input and let the API reject it.
    if (!parsed) return input;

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
