# Gateway · Registro y routing de modelos

La fase 5.3 incorpora un catálogo declarativo con evidencia local. El catálogo inicial vive en `src/config/modelCatalog.ts`. Es independiente de la familia del modelo y contiene ID público, proveedor, tag, digest, cuantización, versión del runtime, capacidades, contexto validado, memoria, benchmark y estado de habilitación/compatibilidad. El inventario real se consulta antes de admitir cada petición. La disponibilidad anunciada por `/v1/models` corresponde a la elegibilidad estática.

## Perfiles

| Alias | Candidatos iniciales, por orden |
|---|---|
| fast | E2B, E4B, 26B |
| balanced | E4B, E2B, 26B |
| quality | 26B, E4B, E2B |
| auto | E2B, E4B, 26B, ordenados dinámicamente |

Auto da prioridad al candidato residente con digest coincidente y después estima la latencia usando TTFT en frío/caliente y tokens de salida divididos por la tasa de generación. La puntuación de calidad desempata, seguida del orden declarado. No se expulsan modelos residentes. Un modelo explícito registrado se ejecuta con el tag asociado o se rechaza; nunca se sustituye por otro. Los tags instalados sin catálogo permanecen accesibles explícitamente mediante la política de admisión original para preservar la transición, y no son candidatos de los alias.

## Evidencia

Valores de Ollama 0.20.5 y ROCm, contexto 4096. Mediana de tres repeticiones calientes de `perf-128-128`, TTFT visible en frío del ensayo cold, máximo VRAM observado durante la campaña y mínimo RAM disponible. Fuente [summary.csv](../benchmarks/baselines/2026-12-21-repeated/summary.csv) y [metadata.json](../benchmarks/baselines/2026-12-21-repeated/metadata.json).

| Modelo | tok/s | TTFT caliente (s) | TTFT frío (s) | Pico VRAM (GiB) | RAM disponible mínima (GiB) | Calidad |
|---|---:|---:|---:|---:|---:|---:|
| gemma4:e2b | 24,724 | 0,371 | 3,718 | 7,230 | 3,219 | 1/5 |
| gemma4:e4b | 12,871 | 0,534 | 4,556 | 9,648 | 2,965 | 1/5 |
| gemma4:26b | 13,594 | 1,251 | 8,143 | 18,148 | 3,030 | 2/5 |

Las puntuaciones corresponden al pequeño corpus de evaluación de la campaña, con las limitaciones de salida y condiciones registradas allí. Los perfiles iniciales son una política configurable acordada, su calidad relativa sigue pendiente de evaluaciones más amplias. Las capacidades de visión, herramientas y audio son propiedades del artefacto inventariado. La fase 5.5 habilita visión, herramientas, JSON estructurado y razonamiento en los modelos compatibles registrados en Ollama. Consultar [gateway-capabilities.md](gateway-capabilities.md).

## Admisión

Todos los endpoints de generación comparten la misma cola. Dentro de la reserva exclusiva, el router comprueba:

- Capacidades solicitadas y contexto configurado frente a la capacidad validada.
- Identidad del artefacto (digest, tamaño, cuantización), versión del runtime, estado de compatibilidad y allowlist.
- Residencia real y presupuesto de RAM/VRAM; para una carga fría registrada se conserva la reserva global de RAM más la caída observada de RAM disponible durante la campaña y se exige VRAM libre suficiente para el mayor valor entre pesos y pico observado, más la reserva global. Son estimaciones conservadoras del host compartido, no asignaciones privadas del modelo.
- El presupuesto contextual estima tokens con bytes UTF-8 del mensaje serializado, incluye herramientas y esquema, reserva 1024 tokens por imagen, más 32 por mensaje y 64 para plantilla, y reserva los tokens de salida solicitados o 256 por defecto. Esta aproximación conservadora puede rechazar peticiones que aceptarían los tokenizadores específicos. Los tres Gemma usan 65 536 tokens por defecto. Con este contexto se observaron picos de 7,727, 10,792 y 19,479 GiB para E2B, E4B y 26B. El catálogo redondea a 8, 11 y 20 GiB antes de sumar la reserva. Las métricas de velocidad de la tabla siguen siendo las de 4K. El gestor llama.cpp conserva su contexto independiente de 4096.

Solo los rechazos de admisión anteriores al envío de inferencia permiten probar el siguiente candidato autorizado. Después del despacho, cualquier error se devuelve al cliente. Las decisiones y alternativas se emiten como JSON sin contenido de conversación. La respuesta OpenAI identifica el modelo realmente ejecutado.

El proveedor llama.cpp se habilita opcionalmente para selecciones explícitas, con una entrada que identifica la revisión y el dispositivo GPU. Consultar [llama-provider.md](llama-provider.md). Los alias siguen seleccionando exclusivamente Ollama durante esta fase.

## Configuración

El catálogo compilado es el valor predeterminado. Para sustituirlo, proporcionar un objeto JSON completo en `MODEL_CATALOG_JSON` (por ejemplo `MODEL_CATALOG_JSON="$(cat catalogue.json)" npm start`). En Ansible, la variable opcional `backend_model_catalog` acepta el mismo objeto; el valor null mantiene el catálogo compilado. La configuración se valida al inicio. Cada perfil contiene una lista de IDs declarados, que puede estar vacía para deshabilitarlo.

Para añadir un modelo, verificar primero su licencia, artefactos, soporte de runtime/GPU y mediciones según AGENTS.md. Incorporar su entrada y referencias en los perfiles que correspondan. Una nueva versión de Ollama o un cambio de digest exige revisar la evidencia y actualizar el catálogo validado antes de que el modelo vuelva a participar en el routing.
