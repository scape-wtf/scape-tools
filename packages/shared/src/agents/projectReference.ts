export interface ProjectDescriptor {
  id: string;
  instruction: string;
  updatedAt: number;
  bounds: { minX: number; minY: number };
  undoneAt?: number;
}
interface ResolvedProject {
  id?: string;
  question?: string;
  choices?: string[];
}
interface HistoryRequest {
  kind: 'undo_assignment' | 'review_assignment';
  subject: string;
}
// Earlier briefs identify places. The current owner instruction authorizes edits.
const continuation =
  /\b(?:extend|expand|enlarge|resume|continue|revisit|restock|carry on|keep working|add (?:onto|to)|(?:we|you) (?:built|made|created)|last (?:time|session)|yesterday|previous (?:build|project)|make .{0,45} (?:bigger|longer))\b/iu;
// "Finish" is also an ordinary material property. Only a command clause can
// use that word to select saved work; property-preservation lists cannot.
const finishCommand =
  /(?:^|[.!?;]\s+|\bthen\s+)(?:(?:can|could|would|will) you\s+)?(?:please\s+)?finish\s+/iu;
const historical =
  /\b(?:last (?:time|session|project|build)|yesterday|where we left off|previous (?:build|project)|(?:we|you) (?:built|made|created)|resume|revisit)\b/iu;
const ignored = new Set(
  'a an and as at before bigger build building built by can continue create did do earlier enlarge expand extend finish first for from here i in into it its keep last latest left longer made make me most more my new of off on one our please previous project recent resume revisit second session that the then this time to up we where with work world would yesterday you your'.split(
    ' ',
  ),
);
const words = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter(w => !ignored.has(w))
      .map(w => w.replace(/s$/u, '')),
  );

// Only remove the configured addressee. A different name or a name-prefix
// lookalike must not turn ordinary text into an imperative for this agent.
function withoutKnownAddressee(text: string, agentName?: string): string {
  const name = agentName?.replace(/ · AI$/u, '').toLowerCase();
  const trimmed = text.trim();
  return name &&
    trimmed.toLowerCase().startsWith(name) &&
    /^[,:! ]/u.test(trimmed.slice(name.length))
    ? trimmed.slice(name.length).replace(/^[,:! ]+/u, '')
    : trimmed;
}

export function requestedProject(
  subject: string | undefined,
  projects: ProjectDescriptor[] | undefined,
  agentName?: string,
): ResolvedProject | undefined {
  if (!Array.isArray(projects) || typeof subject !== 'string') return;
  subject = withoutKnownAddressee(subject, agentName);
  const finishing = finishCommand.exec(subject);
  if (!continuation.test(subject) && !finishing) return;
  const named = (finishing ? subject.slice(finishing.index + finishing[0].length) : subject)
    .replace(/^.*?\b(?:expand|extend|resume|continue|revisit|enlarge|restock|make)\s+/iu, '')
    .split(
      /\b(?:with|by adding|from yesterday|we built|you built|we made|last session|last time|and then)\b/iu,
    )[0];
  const target = words(named);
  const recent = /\b(?:most recent|latest|last (?:project|build|one))\b/iu.test(subject);
  const ranked = projects
    .map(project => {
      const title = words(project.instruction);
      return { project, score: [...target].filter(w => title.has(w)).length };
    })
    .sort((a, b) => b.score - a.score || b.project.updatedAt - a.project.updatedAt);
  const best = ranked[0]?.score ?? 0;
  if (!best && (target.size || !ranked.length)) {
    if (historical.test(subject))
      return {
        question:
          'I couldn’t match that name to a saved build on this floor. What is its saved name or where is it?',
      };
    return;
  }
  if (
    !best &&
    !recent &&
    !/\b(?:it|that|this|previous project|where we left off)\b/iu.test(subject)
  )
    return;
  const matches = ranked.filter(p => p.score === best);
  if (matches.length === 1 || recent) return { id: matches[0].project.id };
  const choices = matches.slice(0, 3).map(p => p.project);
  return {
    choices: choices.map(p => p.id),
    question:
      'Which build? ' +
      choices
        .map(
          (p, i) =>
            i +
            1 +
            '. ' +
            p.instruction.slice(0, 50) +
            ' (' +
            p.bounds.minX +
            ', ' +
            p.bounds.minY +
            ')',
        )
        .join(' · ') +
      '. Reply with its number.',
  };
}

export function historyRequest(
  text: string | undefined,
  agentName?: string,
): HistoryRequest | undefined {
  if (typeof text !== 'string') return;
  const direct = withoutKnownAddressee(text, agentName)
    .replace(/^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/iu, '')
    .replace(/[.!?\s]+$/u, '');
  if (/["“”]|\b(?:if|unless|then|and|except|only|without)\b/iu.test(direct)) return;
  const undo = /^(?:undo|roll back|revert)\s+(.+)$/iu.exec(direct);
  if (undo) return { kind: 'undo_assignment', subject: undo[1] };
  const review =
    /^(?:what did you change|show (?:me )?(?:your|the) (?:edits|changes)|review (?:your|the) (?:edits|changes))(?:\s+(?:in|for|on|to))?(?:\s+(.+))?$/iu.exec(
      direct,
    );
  if (review) return { kind: 'review_assignment', subject: review[1] || 'your last build' };
}

export function assignmentForRequest(
  request: HistoryRequest,
  records: ProjectDescriptor[],
  selected?: string,
): ResolvedProject {
  const active = records.filter(p => request.kind === 'review_assignment' || !p.undoneAt);
  const direct = request.subject.toLowerCase();
  if (
    /^(?:(?:the|your|our|my) )?(?:(?:very |most )?(?:last|recent|latest)(?: (?:build|edit|assignment|project|changes?))?|what you just did|that last one|it)$/u.test(
      direct,
    )
  )
    return active[0]
      ? { id: active[0].id }
      : { question: 'I don’t have a saved assignment to use on this floor.' };
  // A partial title match can identify several places with the same theme.
  // Every named word must match before a destructive operation can be selected.
  const named = words(request.subject);
  const matches = active.filter(project => {
    const title = words(project.instruction);
    return [...named].every(word => title.has(word));
  });
  const result = requestedProject('resume ' + request.subject, matches) ?? {
    question: 'Which saved assignment did you mean?',
  };
  if (selected) {
    if (result.id === selected || result.choices?.includes(selected)) return { id: selected };
    return { question: 'The saved choices changed. Which current assignment did you mean?' };
  }
  return result;
}
