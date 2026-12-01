"""Public final-answer projection for the pinned Antigravity/Gemma stack.

Never concatenate intermediate responses or copy Step.thinking. Gemma channel
delimiters may survive the LiteRT bridge; remove only that documented envelope.
Malformed envelopes fail closed, without including their content in errors.
"""


def visible_text(text):
    if type(text) is not str:
        raise RuntimeError('Final response is not text')
    start, end = '<|channel>', '<channel|>'
    if start in text:
        if (not text.lstrip().startswith(start + 'thought\n') or
                text.count(start) != 1 or text.count(end) != 1):
            raise RuntimeError('Ambiguous model channel envelope')
        text = text.split(end, 1)[1]
    elif end in text:
        # LiteRT can consume the pre-opened thought header while leaving the
        # close delimiter in text. Everything before it is non-public.
        if text.count(end) != 1:
            raise RuntimeError('Ambiguous model channel envelope')
        text = text.split(end, 1)[1]
    if any(token in text for token in ('<|channel', '<channel|', '<|think',
                                       '<think>', '</think>', '<|tool_call',
                                       '<tool_call|', '<|turn>', '<turn|>')):
        raise RuntimeError('Unparsed model control tokens in final response')
    text = text.strip()
    if not text:
        raise RuntimeError('No visible final response')
    return text


async def final_answer(response, conversation):
    from google.antigravity import types
    # Drain the native stream first: lazy responses have not finished yet.
    await response.resolve()
    if response.stop_reason != types.StopReason.UNSPECIFIED:
        raise RuntimeError('SDK did not finish normally')
    steps = {}
    for step in conversation.history:
        steps[(step.trajectory_id, step.step_index)] = step
    model = [s for s in steps.values() if s.source == types.StepSource.MODEL and s.depth == 0]
    if not model:
        raise RuntimeError('No completed final model response')
    last = model[-1]
    if (last.type != types.StepType.TEXT_RESPONSE or last.status != types.StepStatus.DONE or
            last.target != types.StepTarget.USER or last.is_complete_response is not True or
            last.tool_calls or last.error):
        raise RuntimeError('No completed final model response')
    return visible_text(last.content)
