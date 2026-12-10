export interface ValidatedExport {
    featureCount: number;
    geometryTypes: string[];
}

export function validateExportPayload(payload: unknown): ValidatedExport {
    if (!payload || typeof payload !== 'object') {
        throw new Error('Request body must be a JSON object.');
    }

    const record = payload as Record<string, unknown>;
    const geojson = record.geojson as Record<string, unknown> | undefined;

    if (!geojson || typeof geojson !== 'object') {
        throw new Error('Missing geojson object.');
    }
    if (geojson.type !== 'FeatureCollection' || !Array.isArray(geojson.features)) {
        throw new Error('geojson must be a FeatureCollection with a features array.');
    }
    if (geojson.features.length > 10_000) {
        throw new Error('Too many features in a single export.');
    }

    const types = new Set<string>();
    for (const feat of geojson.features) {
        if (!feat || typeof feat !== 'object') {
            throw new Error('Invalid feature entry.');
        }
        const geom = (feat as Record<string, unknown>).geometry as Record<string, unknown> | null | undefined;
        if (geom && typeof geom.type === 'string') {
            types.add(geom.type);
        }
    }

    return {
        featureCount: geojson.features.length,
        geometryTypes: Array.from(types),
    };
}