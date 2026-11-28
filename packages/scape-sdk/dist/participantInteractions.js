import { ObjectActionError, } from './api.js';
import { gizmoWebRoomAllowed } from './web.js';
import { validObjectView } from './view.js';
export function participantInteractions(definition, state, actorId, locked = new Set(), room = null) {
    const view = definition.view?.(structuredClone(state), { actorId, canEdit: false });
    if (view && !validObjectView(view))
        throw new ObjectActionError(400, 'Invalid gizmo controls');
    const choices = [];
    const participant = (action) => Object.hasOwn(definition.actions, action.name) &&
        definition.actions[action.name].permission === 'participant' &&
        !locked.has(action.name);
    function addControls(form, web) {
        for (const control of form.controls) {
            if (control.disabled ||
                control.kind === 'preview' ||
                !participant(control.action) ||
                !control.label.trim())
                continue;
            if (web && !definition.web?.actions?.includes(control.action.name))
                continue;
            choices.push({
                id: (web ? 'web:' : 'control:') + control.id,
                label: control.label,
                action: control.action,
                fields: (control.fields ?? []).map(id => form.fields.find(field => field.id === id)),
                ...(control.confirm ? { confirm: control.confirm } : {}),
                ...(control.pressed !== undefined ? { pressed: control.pressed } : {}),
            });
        }
    }
    if (view)
        addControls(view, false);
    const webForm = definition.web && gizmoWebRoomAllowed(definition.web, room) ? view?.webForm : undefined;
    if (webForm)
        addControls(webForm, true);
    for (const kind of ['tap', 'bump']) {
        const action = definition.interaction?.[kind] ?? (kind === 'tap' ? definition.presentation?.tap : undefined);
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
