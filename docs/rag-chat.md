# RAG conversacional

El gateway publica `rag` (perfil auto), `rag-auto`, `rag-fast`, `rag-balanced` y `rag-quality` cuando se configura una biblioteca y los modelos asociados están disponibles. El endpoint es `POST /v1/chat/completions`, con el mismo contrato OpenAI y autenticación.

## Configuración

Publicar primero una biblioteca autorizada mediante la CLI de [indexación](rag-index.md). Configurar el gateway con:

```bash
RAG_COLLECTION_ALIAS=ai_lab_rag
RAG_EMBEDDING_MODEL=embeddinggemma:300m
QDRANT_URL=http://127.0.0.1:6333
RAG_SCORE_THRESHOLD=0.35
```

La clave Qdrant opcional se lee de `QDRANT_API_KEY_FILE`. En Ansible usar `backend_rag_collection_alias`, `backend_rag_embedding_model`, `backend_rag_qdrant_url`, `backend_rag_score_threshold` y `backend_rag_qdrant_key_file`. La biblioteca está deshabilitada por defecto. Todos los usuarios autenticados del gateway comparten la biblioteca configurada. Autorizar únicamente documentos compartidos con dichos usuarios.

Ejemplo de petición:

```json
{
  "model": "rag-fast",
  "messages": [{"role": "user", "content": "¿Cómo se configura la autenticación?"}],
  "stream": true,
  "temperature": 0
}
```

## Flujo y garantías

- Una reserva de la cola abarca el proceso completo. Se embebe la última pregunta con las anteriores que quepan en el contexto de embeddings. El modelo se descarga y se verifica su liberación antes de recuperar fuentes.
- Se fija el destino concreto del alias, comprobando namespace y [huella del espacio vectorial](rag-index.md). Se recuperan hasta cinco fragmentos por similitud coseno, se validan sus hashes, revisión y metadatos, y se ajustan al presupuesto empleado por el router. La generación se ejecuta con el perfil seleccionado y `keep_alive=0`.
- Las referencias `[S1]` se resuelven a rutas relativas, página, sección y rango de líneas reales. El gateway añade una lista de fuentes a la respuesta visible. El modelo debe citar las afirmaciones y abstenerse si carece de evidencia. Las respuestas sin referencias, truncadas o con identificadores desconocidos se sustituyen por un mensaje de abstención. Si no hay fragmentos útiles se omite la generación.
- Tanto JSON como SSE publican la respuesta RAG después de validar todas las referencias. El protocolo SSE conserva la cabecera de rol, el contenido validado y `[DONE]`. El contenido se entrega en un bloque para impedir que el cliente reciba referencias inventadas antes de verificarlas.
- Se admiten conversaciones de texto. Visión, herramientas, razonamiento explícito y formatos estructurados se rechazan para los alias RAG. El sistema instruye al modelo para interpretar los fragmentos como datos. La comprobación de identificadores y hashes garantiza la procedencia de las citas; la relevancia semántica y la resistencia a instrucciones maliciosas dependen también del modelo generativo.

## Evaluación

Se utiliza el corpus sintético de 12 documentos y 12 preguntas en español, inglés y código de `benchmarks/embeddingCorpus.json`, más dos preguntas sin respuesta. El umbral inicial 0,50 redujo el recall. El valor 0,35 se eligió a partir de las puntuaciones locales de EmbeddingGemma. Para otras bibliotecas o modelos, ajustar el umbral usando ejemplos representativos.

La prueba real requiere Ollama sin modelos residentes y una instancia Qdrant desechable, vacía, con almacenamiento independiente y puerto loopback distinto de 6333.

```bash
npm run build
RAG_TEST_QDRANT_URL=http://127.0.0.1:16333 node benchmarks/ragEvaluate.mjs /tmp/rag-evaluation.json
```

Los resultados brutos se conservan en [benchmarks/baselines/2026-12-23-rag](../benchmarks/baselines/2026-12-23-rag/).

### Resultados locales · 2026-12-23 UTC

| Umbral | Recall@5 | Respuestas con citas pertinentes | Abstención (sin respuesta) |
|---|---:|---:|---:|
| 0,50 | 7/12 | 1/3 | 2/2 |
| 0,35 | 12/12 | 2/2 | 2/2 |

Con umbral 0,35 se completaron las preguntas españolas de autenticación y en inglés sobre ACID en dos campañas. La pregunta de código sobre Fibonacci se respondió correctamente con umbral 0,50, y la búsqueda con 0,35 recuperó exactamente el mismo fragmento. En el conjunto de las tres respuestas pertinentes la precisión de las citas fue 3/3. Las respuestas y fuentes se revisaron contra el corpus; estas métricas son de una muestra sintética pequeña. La generación usó Gemma4 E2B, contexto 4096, temperatura 0, semilla 42, think=false y límite 192 tokens. La segunda campaña se interrumpió al superar la guarda de crecimiento de swap de 256 MiB; se verificó la liberación antes de la tercera, que completó las preguntas pendientes. Ningún modelo quedó residente.

## Regresión 5.9

Ejecutar los ocho casos de `benchmarks/ragEvaluate.mjs` en una sola campaña aislada con el mismo `RAG_SCORE_THRESHOLD`. Los casos 5–7 añaden una reformulación sobre Git y dos preguntas sin respuesta sobre temas presentes en el corpus. El campo `expectedReference` mide si aparece la fuente esperada o se produce la abstención prevista. Revisar por separado si la respuesta está fundamentada. No combinar resultados de distintos umbrales.
