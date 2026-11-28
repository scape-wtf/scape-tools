import { type ObjectAction, type ObjectDefinition, type ObjectField } from './api.js';
/** A concrete interaction offered by a definition to an ordinary participant. */
export interface ParticipantInteraction {
    id: string;
    label: string;
    action: ObjectAction;
    fields: ObjectField[];
    confirm?: string;
    pressed?: boolean;
}
export declare function participantInteractions(definition: ObjectDefinition, state: unknown, actorId: string, locked?: ReadonlySet<string>, room?: string | null): {
    items: import("./api.js").ObjectListItem[];
    choices: ParticipantInteraction[];
    instructions?: string | undefined;
    title: string;
    description: string;
};
