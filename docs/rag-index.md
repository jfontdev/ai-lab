# Gateway · Embeddings e indexación documental

La fase 5.6 incorpora `POST /v1/embeddings` y una CLI de administración para crear bibliotecas locales versionadas en Qdrant. El gateway comparte la cola de admisión con generación y comprueba la identidad del artefacto, versión del runtime, memoria y residencia antes de inferir. Cada petición de embeddings utiliza keep_alive=0 y verifica la liberación antes de entregar la reserva.

## Migración 5.9

La colección v2 identifica tag, digest, dimensión, contexto, versión del runtime y ambos prefijos. Si cambia un parámetro o el alias apunta a v1, la consulta devuelve 503 antes de generar el vector. Ejecuta la CLI indicada abajo con el corpus autorizado y el modelo vigente. El indexador verifica la colección nueva antes de mover el alias y conserva la anterior.

Para permitir rollback a 5.8 sin cambiar el alias en uso, publica v2 con otro alias, por ejemplo `ai_lab_rag_v2`, y configura `RAG_COLLECTION_ALIAS` en el nuevo gateway. Conserva el alias v1 para el release anterior. Si RAG está deshabilitado no hay que migrar datos.

## Modelo seleccionado

Evaluación local en Ollama 0.20.5/ROCm, contexto configurado 2048, 12 documentos sintéticos en español, inglés y código, 12 consultas y lotes de cuatro textos. El resultado corresponde a este corpus pequeño y no a una evaluación general de calidad.

| Modelo | Dimensión | Pesos | Recall@1 | Recall@5 | Mediana de lote caliente |
|---|---:|---:|---:|---:|---:|
| EmbeddingGemma 300M BF16 | 768 | 621,9 MB | 12/12 | 12/12 | 157,43 ms |
| Qwen3 Embedding 0.6B Q8_0 | 1024 | 639,2 MB | 11/12 | 12/12 | 170,13 ms |

EmbeddingGemma queda como valor inicial por recuperación y latencia medidas. Ambos modelos se conservan disponibles explícitamente y tienen sus propios prefijos de consulta/documento, digest, dimensión y presupuesto de memoria en `src/config/embeddingCatalog.ts`. Qwen utiliza una instrucción para consultas y documentos sin prefijo. EmbeddingGemma utiliza los prefijos recomendados en su ficha. EmbeddingGemma 2 270M se aplaza por incompatibilidad de la revisión actual del runtime.

Referencias de artefactos y licencia: [EmbeddingGemma](https://ollama.com/library/embeddinggemma), [ficha de Google](https://gemma.ai/models/embeddinggemma/model-card-v1/), [Qwen3 Embedding](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), [EmbeddingGemma 2](https://ollama.com/library/embeddinggemma-2:270m). Las evidencias locales se conservan en [baselines/2026-12-23-embeddings](../benchmarks/baselines/2026-12-23-embeddings/).

## API de embeddings

```json
{
  "model": "embeddinggemma:300m",
  "input": ["title: none | text: Texto para indexar"],
  "dimensions": 768,
  "encoding_format": "float"
}
```

Se admiten una cadena o un lote de hasta 16 cadenas, encoding_format float o base64 (float32 little-endian), dimensión nativa y user opcional. Se rechazan arrays de IDs de tokens, dimensiones incompatibles y silencioso truncamiento. Los límites de bytes UTF-8 son conservadores frente al contexto. Los contadores se toman de Ollama, con usage nulo si no se comunican.

El endpoint aplica la autenticación Bearer existente. El inventario `GET /v1/models/:id` expone adicionalmente embedding.tag, digest, dimension, context, runtimeVersion y prefijos. La respuesta incluye model_digest y model_runtime_version para que el indexador compruebe la identidad en cada lote. El gateway embebe exactamente las cadenas recibidas; el cliente selecciona el prefijo según su finalidad. Los modelos de embeddings se rechazan en endpoints generativos.

## CLI local

Requisitos: Node 26, compilación TypeScript, `pdftotext` de Poppler, `flock`, servicio Qdrant loopback y acceso autenticado al gateway. El rol Ansible declara las dependencias del sistema y admite `backend_embedding_catalog` como catálogo alternativo.

```bash
npm ci
npm run build
export RAG_ALLOWED_ROOTS='["/ruta/biblioteca"]'
export RAG_GATEWAY_URL='https://AI_LAB_HOST:3000/v1/'
export RAG_GATEWAY_TOKEN_FILE='/ruta/protegida/token'
export NODE_EXTRA_CA_CERTS='/ruta/ca.pem'
export QDRANT_URL='http://127.0.0.1:6333'
npm run index:documents -- --root /ruta/biblioteca --alias ai_lab_rag --model embeddinggemma:300m
```

Ejecutar desde el host de administración con una biblioteca explícitamente autorizada. En un entorno aislado se admite HTTP loopback sin credencial si el gateway está configurado así. QDRANT_API_KEY_FILE es opcional; el valor se lee de archivo. El modelo por defecto se puede cambiar mediante RAG_EMBEDDING_MODEL. RAG_STATE_DIR permite fijar el directorio de bloqueo (por defecto ~/.local/state/ai-lab); los operadores de una misma biblioteca deben utilizar el mismo directorio.

Se admiten Markdown, TXT, PDF con texto extraíble y extensiones de código explícitamente soportadas. Se puede restringir código con `--code-extension .ts` (repetible). Se excluyen archivos ocultos, enlaces simbólicos, directorios de dependencias, nombres asociados a secretos y patrones comunes de claves/credenciales. La detección de contenido es heurística; autorizar únicamente corpus revisados. No se recorren directorios ajenos a RAG_ALLOWED_ROOTS. Límites iniciales: 4 MiB por archivo, 16 MiB de texto total y 20.000 fragmentos.

## Identidad y recuperación

- Fragmentos de hasta 1024 bytes UTF-8, sin cortar caracteres, con hasta 128 bytes de solapamiento de líneas completas. Markdown conserva secciones, PDF conserva páginas y código conserva rangos de líneas.
- SHA-256 del archivo y del fragmento, UUID determinista por fragmento y metadatos de origen relativos a la raíz.
- Colección con namespace ai_lab_rag, huella v2 del espacio vectorial y hash de revisión documental (incluye versión, contexto, prefijos y política de chunking).
- Lotes de cuatro textos, escritura Qdrant con wait=true y verificación de IDs, payload, vectores y recuento exacto. Los lotes ya correctos se reutilizan tras interrupción. Los puntos incompatibles detienen la publicación.
- Tras verificar toda la colección y la identidad del gateway se activa el alias de forma atómica. Las colecciones anteriores se conservan y se pueden recuperar cambiando nuevamente el alias a una revisión anterior verificada. La CLI nunca elimina colecciones.

Los logs del servicio y la CLI contienen identidad del modelo, timings y contadores agregados; los textos y metadatos de origen permanecen en la colección autorizada. La biblioteca compartida se utilizará en 5.7.

## Validación reproducible

```bash
npm run build
node benchmarks/embeddingEvaluate.mjs benchmarks/baselines/nueva-campana
npm test
```

La prueba de integración real utiliza una instancia desechable Qdrant en un puerto loopback diferente del 6333, con almacenamiento separado del servicio activo. Con la instancia vacía preparada, ejecutar `RAG_TEST_QDRANT_URL=http://127.0.0.1:16333 node benchmarks/indexSmoke.mjs`. Crea un corpus sintético de Markdown, TXT, código y PDF, lo indexa dos veces y modifica un archivo para verificar el cambio de alias y la conservación de la primera revisión. Las guardas de memoria y temperatura detienen la prueba si se sobrepasan los límites.

[Contrato Ollama embeddings](https://docs.ollama.com/api/embed) · [Colecciones y alias Qdrant](https://qdrant.tech/documentation/manage-data/collections/).
