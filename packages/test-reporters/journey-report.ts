export const journeyMetadataName = "dusk-journey";
export const journeyMetadataType = "application/vnd.dusk.journey+json";
export const journeyStepActor = "dusk-journey-actor";

export type JourneyMetadata = {
    actors: string[];
    media: Record<
        string,
        | { kind: "screenshot"; actor: string }
        | { kind: "clip"; actor: string; startedAt: string }
    >;
};
