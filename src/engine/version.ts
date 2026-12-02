export const CURRENT_ENGINE_VERSION = '3.0.0';

export function isLegacyEngineVersion(version: string | undefined | null): boolean {
  return version !== CURRENT_ENGINE_VERSION;
}

export interface TitanPublishGuardFailure {
  status: 400 | 422;
  error: string;
}

/**
 * Validación compartida entre cliente, tests de integridad y servidor Express (`POST /api/titan/results`).
 * Garantiza que Titán nunca reciba resultados de versiones antiguas o sin versión, datos sintéticos,
 * ni veredictos «Candidata a demo» con prueba final contaminada o funding estimado.
 */
export function validateTitanResultPayload(
  body: Record<string, unknown> | null | undefined
): TitanPublishGuardFailure | null {
  if (!body || typeof body.runId !== 'string' || typeof body.verdict !== 'string') {
    return { status: 400, error: 'Payload de resultado Titan incompleto.' };
  }

  const dataSource = typeof body.dataSource === 'string' ? body.dataSource : undefined;
  const engineVersion = typeof body.engineVersion === 'string' ? body.engineVersion : undefined;
  const estimatedFundingPoints =
    typeof body.estimatedFundingPoints === 'number' ? body.estimatedFundingPoints : 0;
  const hasEstimatedFunding = Boolean(body.hasEstimatedFunding) || estimatedFundingPoints > 0;

  if (body.syntheticData === true || dataSource === 'Archivo Local Semilla') {
    return {
      status: 422,
      error:
        'No válido: NautiLab prohíbe publicar resultados sobre datos sintéticos o contaminados hacia Titán.',
    };
  }

  if (isLegacyEngineVersion(engineVersion)) {
    return {
      status: 422,
      error: 'Motor antiguo o versión ausente: veredicto no válido para publicar hacia Titán.',
    };
  }

  if (
    body.verdict === 'Candidata a demo' &&
    (body.finalTestContaminated === true || hasEstimatedFunding)
  ) {
    return {
      status: 422,
      error: 'Veredicto Candidata a demo rechazado por prueba final contaminada o funding estimado.',
    };
  }

  return null;
}
