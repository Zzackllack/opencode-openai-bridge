import { DECOY_NOTE } from './tools.mjs';

/**
 * Responses API streams are event-oriented rather than delta-oriented: output
 * items are announced first, then their text or function arguments are streamed,
 * and a terminal event carries the whole response object. The filter below
 * removes the injected decoy tool from both the events and the terminal object,
 * and renumbers output indexes when an item disappears.
 */

const TERMINAL_EVENTS = new Set(['response.completed', 'response.failed', 'response.incomplete']);
const NOTE_ITEM_ID = 'msg_bridge_decoy_note';

export function isTerminalResponsesEvent(event) {
  return TERMINAL_EVENTS.has(event?.type);
}

function noteItem() {
  return {
    id: NOTE_ITEM_ID,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text: DECOY_NOTE, annotations: [] }],
  };
}

/** A response is useful if it has a tool call or non-empty assistant text. */
function hasAnswer(output) {
  return output.some((item) => {
    if (item?.type === 'function_call') return true;
    if (item?.type !== 'message' || !Array.isArray(item.content)) return false;
    return item.content.some(
      (part) => (part?.type === 'output_text' && part.text)
        || (part?.type === 'refusal' && part.refusal),
    );
  });
}

export function createResponsesFilter(injectedName) {
  const droppedItemIds = new Set();
  const droppedIndexes = [];
  let droppedAny = false;
  let noteAdded = false;
  let lastSequence = 0;

  function isDecoyItem(item) {
    return Boolean(injectedName) && item?.type === 'function_call' && item.name === injectedName;
  }

  function keptIndex(index) {
    if (typeof index !== 'number') return index;
    const shift = droppedIndexes.filter((dropped) => dropped < index).length;
    return index - shift;
  }

  /**
   * Strips decoy tools and output items in place. Returns true when the note
   * fallback was appended, so the caller knows to emit its synthetic events.
   */
  function cleanResponse(response, terminal) {
    if (!response || typeof response !== 'object') return false;

    if (injectedName && Array.isArray(response.tools)) {
      response.tools = response.tools.filter(
        (tool) => !(tool?.type === 'function' && tool.name === injectedName),
      );
    }

    if (!Array.isArray(response.output)) return false;

    const output = [];
    for (const item of response.output) {
      if (isDecoyItem(item)) {
        droppedAny = true;
        if (item.id) droppedItemIds.add(item.id);
        continue;
      }
      output.push(item);
    }
    response.output = output;

    const completed = response.status === 'completed' || response.status === undefined;
    if (terminal && completed && injectedName && droppedAny && !noteAdded && !hasAnswer(output)) {
      noteAdded = true;
      output.push(noteItem());
      return true;
    }
    return false;
  }

  function noteEvents(noteIndex, firstSequence) {
    const item = noteItem();
    const textPart = { type: 'output_text', text: DECOY_NOTE, annotations: [] };
    let seq = firstSequence;
    return [
      {
        type: 'response.output_item.added',
        output_index: noteIndex,
        item: { ...item, status: 'in_progress', content: [] },
        sequence_number: seq++,
      },
      {
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: noteIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
        sequence_number: seq++,
      },
      {
        type: 'response.output_text.delta',
        item_id: item.id,
        output_index: noteIndex,
        content_index: 0,
        delta: DECOY_NOTE,
        logprobs: [],
        sequence_number: seq++,
      },
      {
        type: 'response.output_text.done',
        item_id: item.id,
        output_index: noteIndex,
        content_index: 0,
        text: DECOY_NOTE,
        logprobs: [],
        sequence_number: seq++,
      },
      {
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: noteIndex,
        content_index: 0,
        part: textPart,
        sequence_number: seq++,
      },
      {
        type: 'response.output_item.done',
        output_index: noteIndex,
        item,
        sequence_number: seq++,
      },
    ];
  }

  return {
    /** Rewrites one upstream event into zero or more client events. */
    rewrite(event) {
      if (!event || typeof event !== 'object') return [];

      lastSequence = Math.max(lastSequence, Number(event.sequence_number) || 0);

      if (isDecoyItem(event.item)) {
        droppedAny = true;
        if (event.item.id) droppedItemIds.add(event.item.id);
        if (typeof event.output_index === 'number' && !droppedIndexes.includes(event.output_index)) {
          droppedIndexes.push(event.output_index);
        }
        return [];
      }

      if (event.item_id && droppedItemIds.has(event.item_id)) return [];
      if (!event.item_id && typeof event.output_index === 'number'
        && droppedIndexes.includes(event.output_index)) {
        return [];
      }

      const terminal = isTerminalResponsesEvent(event);
      const addedNote = event.response ? cleanResponse(event.response, terminal) : false;

      if (typeof event.output_index === 'number') {
        event.output_index = keptIndex(event.output_index);
      }

      if (!addedNote) return [event];

      const noteIndex = event.response.output.findIndex((item) => item.id === NOTE_ITEM_ID);
      const events = noteEvents(noteIndex, lastSequence + 1);
      // Keep response.completed as the last event even though the note events
      // logically belong before it.
      event.sequence_number = lastSequence + events.length + 1;
      return [...events, event];
    },
  };
}
