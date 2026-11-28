import {
  ObjectActionError,
  type ObjectAction,
  type ObjectDefinition,
  type ObjectField,
  type ObjectView,
} from './api.js';
import { gizmoWebRoomAllowed } from './web.js';
import { validObjectView } from './view.js';

/** A concrete interaction offered by a definition to an ordinary participant. */
export interface ParticipantInteraction {
  id: string;
  label: string;
  action: ObjectAction;
  fields: ObjectField[];
  confirm?: string;
  pressed?: boolean;
}

export function participantInteractions(
  definition: ObjectDefinition,
  state: unknown,
  actorId: string,
  locked: ReadonlySet<string> = new Set(),
  room: string | null = null,
) {
  const view = definition.view?.(structuredClone(state), { actorId, canEdit: false });
  if (view && !validObjectView(view)) throw new ObjectActionError(400, 'Invalid gizmo controls');
  const choices: ParticipantInteraction[] = [];
  const participant = (action: ObjectAction) =>
    Object.hasOwn(definition.actions, action.name) &&
    definition.actions[action.name].permission === 'participant' &&
    !locked.has(action.name);
  function addControls(form: Pick<ObjectView, 'fields' | 'controls'>, web: boolean) {
    for (const control of form.controls) {
      if (
        control.disabled ||
        control.kind === 'preview' ||
        !participant(control.action) ||
        !control.label.trim()
      )
        continue;
      if (web && !definition.web?.actions?.includes(control.action.name)) continue;
      choices.push({
        id: (web ? 'web:' : 'control:') + control.id,
        label: control.label,
        action: control.action,
        fields: (control.fields ?? []).map(id => form.fields!.find(field => field.id === id)!),
        ...(control.confirm ? { confirm: control.confirm } : {}),
        ...(control.pressed !== undefined ? { pressed: control.pressed } : {}),
      });
    }
  }
  if (view) addControls(view, false);
  const webForm =
    definition.web && gizmoWebRoomAllowed(definition.web, room) ? view?.webForm : undefined;
  if (webForm) addControls(webForm, true);
  for (const kind of ['tap', 'bump'] as const) {
    const action =
      definition.interaction?.[kind] ?? (kind === 'tap' ? definition.presentation?.tap : undefined);
    if (action && participant(action))
      choices.push({ id: kind, label: kind + ' · ' + action.name, action, fields: [] });
  }
  return {
    title: view?.title || definition.label,
    description: view?.description || definition.hint,
    ...(webForm?.description ? { instructions: webForm.description } : {}),
    items: view?.items ?? [],
    choices,
  };
}
