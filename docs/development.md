# Desarrollo del gateway

Sigue el [arranque local](../README.md) antes de modificar el servicio. Tras editar TypeScript, ejecuta `npm run build` antes de reiniciar. `npm test` ya incluye la compilación.

## Recorrido de una petición

1. [server.ts](../src/server.ts) crea Express, servicios compartidos y routers. Un router asocia ruta y controller.
2. [openai.ts](../src/controllers/openai.ts) valida el cuerpo antes de ocupar la cola. [requestScope.ts](../src/http/requestScope.ts) propaga el plazo y la desconexión a través de un único AbortSignal.
3. [chatQueue.ts](../src/services/chatQueue.ts) reserva un turno FIFO. [completion.ts](../src/services/completion.ts) decide si recuperar documentos antes de generar. RAG usa el turno existente para embeddings y generación. Adquirirlo de nuevo bloquearía la petición.
4. [chat.ts](../src/services/chat.ts) coordina admisión, proveedor y métricas. [completionWriter.ts](../src/http/completionWriter.ts) traduce los eventos al contrato JSON o SSE y espera cada escritura. El turno termina al resolver o fallar la operación.
5. Los errores HTTP y los errores tras enviar cabeceras se procesan en `src/errors/`. Para investigar fallos correlaciona `X-Request-Id` con el journal sin registrar prompts ni credenciales.

## Configuración

[backend.ts](../src/config/backend.ts) contiene los valores por defecto y sus validaciones. El proceso lee variables de entorno al arrancar.

| Variables | Uso |
|---|---|
| HOST, PORT, OLLAMA_URL | Por defecto 127.0.0.1, 3000 y http://127.0.0.1:11434 |
| BACKEND_API_KEY_FILE, BACKEND_TLS_CERT_FILE, BACKEND_TLS_KEY_FILE | Rutas protegidas para Bearer y TLS, obligatorias fuera de loopback |
| MODEL_CATALOG_JSON | Sustituye el catálogo de chat. Los perfiles y alias RAG se reservan incluso con RAG deshabilitado |
| RAG_COLLECTION_ALIAS, RAG_EMBEDDING_MODEL, RAG_SCORE_THRESHOLD | Activa la biblioteca, selecciona el modelo y configura el umbral |
| LLAMA_MANAGER_URL, LLAMA_MANAGER_TOKEN_FILE | Configuración conjunta del gestor opcional |

Un 409 al pasar de chat a embeddings puede indicar que Ollama todavía mantiene un modelo residente. Consulta `ollama ps` y espera a su liberación. Evita desalojar sesiones ajenas.

## Pruebas

- Para iterar sobre una suite, ejecuta `npm run build && node --test test/modelRouting.test.js`. Las simulaciones compartidas están en `test/fixtures/backend.js`.
- Para incluir el SDK Python, instala `openai==3.75.0` en un entorno virtual y ejecuta `OPENAI_TEST_PYTHON="$VIRTUAL_ENV/bin/python" npm test`. Sin esa variable se omite esa prueba.
- Ejecuta `python3 -m unittest discover -s ansible/maintenance -p 'test_*.py'` con Python 3.12. [CI](../.github/workflows/validate.yml) recoge perfiles y comandos de sintaxis.
- Los benchmarks reales usan la GPU compartida y requieren coordinación previa. [El monitor](../benchmarks/shared/resourceMonitor.mjs) entrega RAM y swap en bytes y temperatura DIMM en milésimas de grado. Cada experimento aplica sus límites.
