# AI Lab

## Contexto del proyecto

- Repositorio `jfontdev/ai-lab`, checkout de trabajo habitual `~/ai-stack` en el GEEKOM A9 Max.
- Plataforma de inferencia local sobre Ubuntu Server 24.04 LTS, AMD Ryzen AI 9 HX 370, Radeon 890M (gfx1150), 32 GB DDR5-5600 compartidos y NVMe de 1 TB.
- Stack actual: Ollama (ROCm integrado), OpenWebUI y Qdrant en Docker, backend Node.js/Express bajo systemd y aprovisionamiento Ansible.
- Gateway 0.4.0. Empezar por [README.md](README.md) y [desarrollo](docs/development.md). Consultar docs/PROGRESS.md para mediciones y docs/ROADMAP.md para el orden de implementación.
- Mantener una fuente de verdad para perfiles, límites y validaciones. Separar transporte HTTP y lógica de servicio. Revisar funciones largas por responsabilidad antes de introducir abstracciones. Usar withInferenceSlot para operaciones exclusivas y esperar la última escritura antes de devolver el turno.
- Modelos de referencia instalados: `gemma4:e2b`, `gemma4:e4b`, `gemma4:26b`. El modelo de 26B tiene una referencia histórica aproximada de 10 tokens/s. Usar los tags, digests y mediciones del inventario actualizado para las comparaciones.

## Restricciones operativas

- Mantener los 32 GB actuales. La iGPU y la CPU comparten memoria física y ancho de banda. En la auditoría inicial amdgpu reportó 24 GiB de VRAM dedicada a la iGPU y Linux solo 7,4 GiB de RAM general. Comprobar estas cifras al inicio de cada campaña de pruebas.
- Ejecutar un único modelo pesado a la vez. Comprobar `ollama ps` o `/api/ps`, actividad de los servicios y disponibilidad de memoria antes de cargar otro modelo. Coordinar las pruebas que puedan desplazar una sesión en uso.
- Preservar el servicio existente y sus datos. No eliminar modelos, volúmenes o datos sin autorización. No cambiar drivers, BIOS, kernel ni configuración privilegiada sin aprobación del propietario.
- Las pruebas de runtimes alternativos deben ejecutarse aisladas, sobre puertos distintos y con versiones identificadas. Antes de probar un modelo verificar arquitectura, licencia, artefactos, tamaño, versión mínima del runtime, memoria para pesos/KV/buffers y soporte de la GPU.
- Trabajar en ramas independientes de `main`. Desde 4.4, el backend systemd usa un checkout detached de release (`~/ai-lab-experiments/releases/5.8-29e2ff7` al cierre de 5.8). Se conserva `~/ai-lab-experiments/releases/4.4-6cdcdc7` para recuperación. No editar el release activo durante desarrollo; consultar `systemctl show ai-backend -p BindReadOnlyPaths` para confirmar el release real. Preservar el checkout anterior y su bind `qdrant_storage/` durante la ventana de recuperación. Desplegar desde otro release revisado y con aprobación.
- Política acordada de red: OpenWebUI y API del backend accesibles en la LAN IPv4, backend con HTTPS (CA local confiable) y token Bearer. Ollama y Qdrant solo loopback. Aplicar firewall, certificados y migración del puerto Qdrant únicamente durante despliegue autorizado.
- El contenedor Qdrant original `qdrant-pre-rebind` permanece detenido para recuperación y comparte el bind con el activo; nunca arrancar ambos. Conservar la copia de 4.4 hasta que el propietario autorice su retirada.
- Proteger credenciales, claves API, configuración de usuarios y datos privados. En logs, inventarios y resultados incluir solo los campos necesarios, redactando secretos y datos sensibles.

## Desarrollo y validación

- `src/server.ts` es el punto de entrada del backend Express 5 con TypeScript estricto, ESM y Node.js 26. Usar la versión fijada en `.nvmrc`; `npm run build` compila mediante `tsc` a `dist/`, `npm run typecheck` comprueba tipos sin emitir archivos, `npm test` compila y ejecuta `node:test`, y `npm start` ejecuta `dist/server.js`. El backend escucha en el puerto 3000 y Ollama en 11434. OpenWebUI usa 8080 y Qdrant 6333.
- Antes de optimizar, registrar versiones, modelo y digest, cuantización, tamaño y contexto real, backend de GPU, carga de sistema, condiciones de muestreo y métricas. Separar carga del modelo, prefill, TTFT, generación y latencia total. Las métricas de Ollama están en el registro NDJSON terminal y sus duraciones se expresan en nanosegundos.
- Para comparar runtimes usar los mismos pesos cuando sea viable, prompts, plantillas, contexto, semillas, límite de salida y condiciones de caché. Repetir y conservar resultados brutos. Los números publicados por otros equipos sirven de referencia, no como mediciones propias.
- Usar arrow functions para funciones y callbacks cuando el flujo no requiera semántica de generador ni enlace dinámico de `this`. Organizar los tests con `describe` y estructura Given/When/Then mediante `node:test`.
- En código TypeScript y JavaScript, documentar funciones, métodos y contratos con JSDoc (`@param`, `@returns`, `@throws` cuando corresponda). Usar comentarios de línea para explicar decisiones, invariantes y lógica no evidente. Separar bloques lógicos dentro de las funciones y métodos con líneas en blanco para que el flujo sea fácil de recorrer visualmente. Mantener la documentación alineada con el comportamiento.
- Priorizar código con espacio visual: agrupar las instrucciones por propósito, dejar una línea en blanco entre validación, preparación, ejecución, tratamiento de resultados y limpieza cuando existan, y separar las comprobaciones consecutivas que tengan propósitos distintos. Usar bloques con llaves para las condiciones que contienen acciones, incluso cuando haya una única instrucción. Distribuir firmas largas, condiciones compuestas, objetos y llamadas con varios argumentos en varias líneas. Extraer valores intermedios con nombres descriptivos cuando una expresión compacta dificulte su lectura.
- Añadir comentarios de línea dentro de las funciones antes de los bloques con una decisión, comprobación, secuencia o invariante relevante. Explicar el propósito y el motivo (por ejemplo, qué protege una validación, por qué se mantiene la reserva, cuándo se libera un recurso o qué exige el protocolo). Conservar las explicaciones útiles en las funciones complejas y evitar comentar instrucciones evidentes palabra por palabra.
- Corregir el streaming y sus métricas con pruebas de fragmentación NDJSON/UTF-8, framing SSE, errores HTTP, desconexiones, backpressure, cancelación y concurrencia. Mantener `/health` y el contrato existente de `/chat` durante la transición; documentar cambios observables.
- Validar Ansible en perfiles local y remoto con `--syntax-check` y, en un entorno de prueba, convergencia e idempotencia. Inventariar mounts, puertos y configuración efectiva antes de reconciliar recursos. Consultar `ansible/README.md` y `ansible/VERIFY.md`.

## Arquitectura y convenciones del gateway

- La API pública incluye `/v1/models`, `/v1/models/:id`, `/v1/chat/completions` y `/v1/embeddings`. Consultar [docs/openai-api.md](docs/openai-api.md). Ambos endpoints de generación comparten un único servicio de inferencia y cola de admisión por aplicación. Consultar [docs/model-routing.md](docs/model-routing.md) para el catálogo declarativo, los perfiles y las verificaciones de identidad, contexto y memoria. Los alias solo pueden seleccionar candidatos declarados y validados; las alternativas se prueban antes del despacho. Consultar [docs/llama-provider.md](docs/llama-provider.md) para el gestor llama.cpp opcional. Hasta validar la integración de OpenWebUI, llama.cpp se solicita explícitamente y las inferencias directas de administración deben coordinarse con el gateway. Consultar [docs/gateway-capabilities.md](docs/gateway-capabilities.md) para visión, herramientas, JSON estructurado y razonamiento. Validar entradas externas y capacidades del modelo antes del despacho. Las herramientas solo se describen y retornan para ejecución por el cliente; el gateway no ejecuta código generado. Validar la salida JSON antes de emitir contenido estructurado. Consultar [docs/rag-index.md](docs/rag-index.md) para el endpoint de embeddings y la ingestión explícita. Compartir la cola de inferencia con generación, verificar la descarga del modelo de embeddings, mantener colecciones versionadas y activar alias solo después de comprobar todos los puntos. Consultar [docs/rag-chat.md](docs/rag-chat.md) para RAG conversacional. Mantener una sola reserva de inferencia durante embedding, recuperación y generación. Fijar la revisión de la colección por petición y validar referencias antes de publicar la respuesta.

Mantener el código fuente TypeScript en `src/` y el JavaScript generado por el compilador en `dist/`. Usar `strict: true` y `module: NodeNext`.

| Directorio o archivo | Responsabilidad |
|---|---|
| `src/server.ts` | Inicialización de Express, montaje de routers y middleware, creación del listener HTTP/HTTPS y arranque. |
| `src/routers/` | Declaración de rutas, métodos HTTP y middleware asociado. Delegar las peticiones en los controladores. |
| `src/controllers/` | Gestionar el ciclo de vida HTTP, interpretar la petición, invocar servicios y construir respuestas HTTP o SSE. |
| `src/services/` | Lógica de negocio, coordinación de inferencia, admisión, colas, concurrencia y procesamiento de resultados. Mantener los servicios independientes de Express. |
| `src/domain/` | Tipos y contratos del dominio, validación de entradas y reglas de dominio. |
| `src/providers/` | Integraciones con runtimes mediante la interfaz de inferencia común, protocolos y normalización de respuestas. |
| `src/indexing/` | Extracción documental autorizada, fragmentación determinista, cliente de embeddings y almacenamiento Qdrant versionado. |
| `src/cli/` | Comandos explícitos de administración local, con validación de parámetros y coordinación a través del gateway. |
| `src/management/` | Gestor aislado de procesos llama.cpp, validación de artefactos, arranque y liberación de recursos. |
| `src/config/` | Configuración del gateway, lectura y validación de variables de entorno y credenciales. |
| `src/http/` | Middleware HTTP reutilizable, autenticación y utilidades de transporte como SSE. |
| `src/errors/` | Clases de error compartidas y manejadores de errores HTTP, SSE y Express. |
| `src/observability/` | Métricas, tiempos de inferencia y lógica de observabilidad. |

El flujo habitual es router → controlador → servicio → proveedor. Registrar eventos JSON correlacionados con `request_id`, métricas de generación y muestras de memoria según [docs/gateway-release.md](docs/gateway-release.md). Excluir prompts, contenido, cabeceras, credenciales y rutas de documentos de los logs. Centralizar los manejadores de error en `src/errors/` y mantener las capturas locales necesarias para la recuperación y liberación de recursos cerca de la operación correspondiente.

- Usar **camelCase para todos los nombres de archivos TypeScript**, empezando con minúscula, incluidos los nuevos módulos (por ejemplo, `chatQueue.ts`, `httpError.ts` y `handleChatError.ts`).
- Usar imports explícitos con extensión `.js` en los módulos relativos, conforme a ESM y NodeNext, aunque el archivo fuente sea `.ts`.
- Validar y tipar los datos externos en tiempo de ejecución antes de consumirlos como contratos del dominio. Conservar JSDoc y comentarios de lógica. En archivos TypeScript, declarar los tipos en las firmas, interfaces y alias de TypeScript. Usar JSDoc para la documentación descriptiva, sin duplicar los tipos con anotaciones entre llaves. Los datos externos se reciben como `unknown` hasta validarlos. Mantener `noUncheckedIndexedAccess` habilitado.
- Los tests HTTP y unitarios deben verificar el JavaScript compilado en `dist/`.

## Continuidad entre sesiones

1. Leer `docs/PROGRESS.md`, `docs/ROADMAP.md` y comprobar el estado de Git antes de editar.
2. Elegir la siguiente fase o tarea acordada en el roadmap y confirmar las precondiciones del equipo mediante consultas de solo lectura.
3. Implementar y validar incrementos pequeños. Actualizar el registro con fecha UTC, rama, cambios, comandos o parámetros reproducibles, resultados y cuestiones pendientes. Mantener separadas las mediciones locales, las fuentes externas y las hipótesis.
4. Antes de un despliegue, documentar impacto, pruebas y recuperación de la versión anterior; respetar la aprobación necesaria para cambios privilegiados y la conservación de datos.
