// The crew's model replies for NS-1, recorded in OpenAI's wire format and served by Omega's replay to its real provider
// code. Only the model's choices are recorded: every tool call runs for real, and each `expect` checks that the model
// was shown the real tool result it is answering (a failing test before the fix, a passing one after).
// The crew diagnoses; the fix itself goes to Tirion (ask_tirion), which edits the file. With NIGHTSHIFT_MODEL set (for
// example ollama:qwen3:8b) none of this is used. Only NS-1 has recorded replies.
export function recorded(replyExchange, model, ticketId = 'NS-1') {
  if (ticketId !== 'NS-1') throw new Error(`no recorded crew replies for ${ticketId}; set NIGHTSHIFT_MODEL to run a live model`);
  const call = (id, name, args, expect) =>
    replyExchange(model, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] }, expect);
  return [
    call('01', 'run_tests', {}, { tools: ['run_tests', 'read_file', 'ask_tirion', 'post', 'open_pr'], userIncludes: ['NS-1'] }),
    call('02', 'read_file', { path: 'app/due.js' }, { toolResultIncludes: ['"passed":false'] }),
    call('03', 'ask_tirion', { path: 'app/due.js', find: 't.at < end', replace: 't.at <= end', why: 'a ticket due on the last day of the window is dropped: the end must be included' },
      { toolResultIncludes: ['t.at < end'] }),
    call('04', 'run_tests', {}, { toolResultIncludes: ['"ok":true'] }),
    call('05', 'post', { text: '2 of 4 tests failed (a ticket due on the last day of the window was dropped). Tirion changed `<` to `<=` in app/due.js; all tests pass. Opening a draft PR.' },
      { toolResultIncludes: ['"passed":true'] }),
    call('06', 'open_pr', {
      title: 'NS-1: due-soon list for the morning stand-up',
      body: "Adds `dueSoon(tickets, now, days)` in app/due.js with tests.\n\nNight crew: the builder's version dropped tickets due on the last day of the window (`<` instead of `<=`). The crew diagnosed it and Tirion made the fix; `node --test 'test/*.test.js'` passes.",
    }, { toolResultIncludes: ['"posted":true'] }),
    replyExchange(model, { id: '07', text: "The builder's NS-1 code failed 2 of 4 tests: a ticket due exactly at the end of the window was left out. The crew traced it to one comparison in app/due.js and asked Tirion to change `<` to `<=`; it re-ran the tests (all pass) and handed the branch to open_pr (its row below says whether a draft PR was opened). No tests were changed." },
      { toolResultIncludes: ['"opened"'] }),
  ];
}
