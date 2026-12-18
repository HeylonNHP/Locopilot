/**
 * What a request's INPUT costs in provider tokens: the history, the tool
 * schemas the request carries, and (for a tool-call turn that is still
 * running) the assistant message and the results that have not joined the
 * history yet.
 *
 * Server-only: do not import this module from client code (it pulls in the
 * tokenizer).
 */
import type { ChatMessage } from '@/services/llm';

import { applyTokenCalibration } from '@/services/tokenCalibration';
import { countMessagesTokens, countRawTextTokens } from '@/services/tokenizer';

/**
 * Builds a counter for the tool schemas of one request.
 *
 * The schemas are serialised and tokenised ONCE per model (the raw count is
 * cached), and the calibration is applied on every call, so a mid-turn model
 * switch or a calibration update is followed without re-tokenising a payload
 * that can be tens of thousands of characters. This equals
 * `countCalibratedTextTokens(JSON.stringify(tools ?? []), model)`.
 *
 * @param tools - the schemas as sent; `undefined` counts as an empty list.
 * @returns a function from the model name to the calibrated schema tokens.
 */
export function createToolSchemaTokenCounter(
  tools: readonly unknown[] | undefined
): (model: string) => number {
  const serialised = JSON.stringify(tools ?? []);
  const rawByModel = new Map<string, number>();
  return (model: string): number => {
    let raw = rawByModel.get(model);
    if (raw === undefined) {
      raw = countRawTextTokens(serialised, model);
      rawByModel.set(model, raw);
    }
    return applyTokenCalibration(model, raw);
  };
}

/**
 * The calibrated input size of a request: the messages plus the tool schemas.
 *
 * @param messages     - the history the request carries.
 * @param model        - the model that will receive it.
 * @param schemaTokens - from {@link createToolSchemaTokenCounter}.
 */
export function countRequestInputTokens(
  messages: ChatMessage[],
  model: string,
  schemaTokens: (model: string) => number
): number {
  return countMessagesTokens(messages, model) + schemaTokens(model);
}

/**
 * Tokens of a tool-call turn that is still running: the assistant message
 * that made the calls and the results collected so far. Neither is in the
 * history until the whole batch has run, so a tool that measures the room
 * left while it runs must add them. 0 when there is nothing in flight.
 */
export function countInFlightBatchTokens(
  model: string,
  assistant: ChatMessage | undefined,
  results: readonly ChatMessage[]
): number {
  const batch = [...(assistant ? [assistant] : []), ...results];
  return batch.length > 0 ? countMessagesTokens(batch, model) : 0;
}
