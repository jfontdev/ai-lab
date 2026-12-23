# AI Lab 0.4.0 · Gateway release

## Observabilidad

`journalctl -u ai-backend -o cat` contiene eventos JSON estructurados. Cada petición tiene un `request_id` generado por el servidor, devuelto también en la cabecera `X-Request-Id`. Los eventos asociados comparten el mismo identificador.

| Evento | Campos principales |
|---|---|
| `request` | endpoint normalizado, estado efectivo, resultado, duración total en ms |
| `request_failure` | estado efectivo, cancelación, timeout (también después de cabeceras SSE) |
| `model_routing` | modelo, proveedor, perfil y alternativas rechazadas antes del despacho |
| `inference` | cola, admisión, carga, prefill, TTFT, generación, tokens/s, razón final, etapa RAG previa |
| `inference_resources` | mínimo de RAM y VRAM disponibles, pico RSS del gateway, número de muestras |
| `embedding` | modelo, proveedor, tamaño del lote, cola, admisión, duración y tokens |
| `embedding_release` | duración de la comprobación de descarga |
| `embedding_resources` | muestras de memoria durante embedding y descarga |
| `rag_retrieval` | colección, resolución del alias, embedding, recuperación, cantidad recuperada e incluida |

Los tiempos de `inference` conservan segundos y los contadores nativos de Ollama se convierten de nanosegundos. La métrica `queue_s` termina en la adquisición de la reserva. Para RAG, `rag_pre_generation_s` mide la etapa de embeddings y recuperación previa a la admisión generativa. TTFT se mide desde el despacho al primer fragmento generado, con una métrica separada para el primer texto visible. `request.elapsed_ms` incluye entrega HTTP y backpressure. Las muestras cada 500 ms describen memoria disponible del host e iGPU y RSS del gateway; si un contador no existe se comunica `null`. Los logs excluyen prompts, respuestas, documentos, cabeceras y credenciales.

## OpenWebUI

El contenedor de referencia utiliza red host y una versión fijada de OpenWebUI. La opción Ansible `backend_openwebui_gateway_trust=true` copia solo la CA pública a su almacén de certificados, actualiza el bundle y reinicia el contenedor cuando cambia la confianza. Comprueba HTTPS y el nombre/IP desde Python dentro del contenedor. Se conserva el volumen existente y la verificación TLS permanece activada. La versión instalada usa el almacén TLS del sistema; versiones actuales también ofrecen variables para bundles personalizados ([documentación OpenWebUI](https://docs.openwebui.com/troubleshooting/models-unreachable/)).

### Alta de la conexión 6.1

Usar una conexión de servidor, gestionada por el administrador. El contenedor hará las llamadas HTTPS y verificará el certificado. El navegador solo necesita llegar a OpenWebUI.

1. Desde un equipo de la LAN, abrir un túnel con `ssh -N -L 127.0.0.1:18080:127.0.0.1:8080 jordi@192.168.1.39` y entrar en `http://127.0.0.1:18080`. También se puede reenviar el puerto 8080 desde VS Code Remote SSH. Evitar enviar la clave por HTTP directo sobre la LAN.
2. En **Administración → Ajustes → Conexiones**, añadir una conexión OpenAI compatible. Si la URL ya existe, revisar esa entrada para evitar duplicados. Conservar Ollama y las demás conexiones.
3. Configurar los campos de la tabla. Verificar, guardar y actualizar el selector de modelos.

| Campo | Valor en el host de referencia |
|---|---|
| URL base | `https://192.168.1.39:3000/v1` |
| Autenticación | Bearer con el contenido de `/etc/ai-lab/credentials/backend-api-key`, sin anteponer la palabra Bearer. Leerlo solo en una terminal privada con sudo. |
| Prefijo de ID | `lab`, sin punto final |
| IDs de modelos | Dejar vacío para descubrir el inventario real. En 0.8.12 una lista manual sustituye la consulta a /models. |
| Verificación TLS | Activada |

El prefijo identifica al proveedor en el selector. OpenWebUI lo elimina antes de reenviar la petición. Por ejemplo, seleccionar `lab.fast` solicita `fast` al gateway. La conexión directa a Ollama sigue disponible y sus solicitudes quedan fuera de la cola del gateway.

| Perfil | Selección con el catálogo de referencia |
|---|---|
| `lab.fast` | Prioriza E2B |
| `lab.balanced` | Prioriza E4B |
| `lab.quality` | Prioriza 26B cuando hay recursos suficientes |
| `lab.auto` | Considera residencia, latencia estimada y calidad medida |

### Chats con OpenWebUI 0.14.3

Desde 6.1.2, los perfiles Gemma usan 65 536 tokens en Ollama y aceptan hasta 64 herramientas. Las descripciones y esquemas comparten el presupuesto de 64 KiB con el historial. En el ensayo con OpenWebUI 0.14.3 se recibieron 26 definiciones. Una lista vacía equivale a omitir `tools`.

Tras actualizar el gateway, abrir **Administración → Ajustes → Modelos → lab.fast → Capacidades**, activar **Builtin Tools**, guardar y abrir un chat nuevo. Repetir en los perfiles que se quieran usar. Pedir la hora actual mediante `get_current_timestamp` y comprobar que el chat muestra la llamada y su resultado. OpenWebUI ejecuta las herramientas habilitadas. El gateway valida la petición y devuelve la llamada al cliente.

### Validación y recuperación

Desde la raíz del checkout, ejecutar esta comprobación de solo lectura en el servidor.

```bash
docker exec -i open-webui python - --ip 192.168.1.39 < ansible/maintenance/checkOpenWebUI.py
```

Comprueba TLS, salud y rechazo de inventario anónimo. Para OpenWebUI 0.8.12 y 0.14.3 con SQLite local comprueba también la URL, el estado y el prefijo guardados. La salida 0 significa configuración encontrada, 2 indica una entrada ausente, deshabilitada, duplicada o con otro prefijo y 1 indica fallo de comprobación. No consulta claves, genera texto ni acredita una sesión autenticada.

Con `ollama ps` vacío y memoria disponible, abrir desde el otro equipo una conversación nueva con `lab.fast` y pedir una respuesta corta sin datos privados. Confirmar que llega la respuesta completa. Revisar los eventos de los últimos minutos en el host.

```bash
journalctl -u ai-backend --since '5 minutes ago' -o cat | grep -E '"event":"(model_routing|inference|request)"'
```

Buscar el mismo `request_id` en la selección de `fast`, la inferencia terminada y la petición a `/v1/chat/completions` con estado 200. Las tareas automáticas de título pueden generar peticiones adicionales. Si faltan eventos, revisar qué proveedor se seleccionó. Ante errores de certificado comprobar la IP y la CA del contenedor. Ante 401 comprobar la clave y la URL. Para revertir, desactivar solo la nueva conexión y seleccionar el proveedor anterior.

El ensayo `ansible/maintenance/rehearsalGateway.py` está reservado a la VM desechable. Comprueba el prefijo con un modelo sintético, JSON y SSE, y restaura la configuración anterior en un bloque finally. La prueba real en la LAN sigue siendo independiente.

## Validación reproducible

```bash
npm ci
npm run typecheck
npm test
python3 -m unittest discover -s ansible/maintenance -p 'test_*.py' -v
```

Para comparar con la campaña de Ollama del 21 de diciembre, `node benchmarks/gatewayEvaluate.mjs /tmp/gateway-evaluation.json` reutiliza el prompt, modelo/digest, semilla, temperatura, contexto 4096 y límite de salida de los casos frío y caliente. El gateway usa Chat Completions y el baseline la API Generate, por lo que se registran los conteos de entrada reales y la diferencia de plantilla. El script comprueba residencia inicial, memoria y temperatura y espera la expiración de la residencia corta al acabar. Ejecutar solo durante un intervalo sin inferencias activas.

## Despliegue posterior a 4.4

Esta actualización utiliza un checkout detached revisado, preservando el release 4.4 activo y sus datos. Los pasos de la migración inicial 4.4 no se repiten: Qdrant ya está limitado a loopback, el firewall está instalado y las credenciales se conservan. El script inicial `deploy.sh` y su rollback tienen precondiciones específicas de 4.4. Ver el procedimiento de actualización y recuperación en [ansible/GATEWAY-RELEASE.md](../ansible/GATEWAY-RELEASE.md).


## Resultados locales · 2026-12-23 UTC

| E2B, 128 tokens generados | TTFT frío | TTFT caliente | Tokens/s frío | Tokens/s caliente |
|---|---:|---:|---:|---:|
| Baseline Ollama Generate (21 dic) | 3,718 s | 0,243 s | 24,00 | 24,71 |
| Gateway Chat Completions | 4,130 s | 0,199 s | 23,32 | 24,69 |

Se verificó el mismo digest, Ollama 0.20.5, contexto 4096 y residencia 100 % GPU (7716247936 bytes). El gateway reportó 148 tokens de entrada, 128 de salida en ambas peticiones. RAM mínima 3815735296 bytes, swap +118718464, DIMM máximo 45,75 °C. Ollama quedó vacío. La secuencia explícita llama.cpp Vulkan y Ollama también se completó con texto visible, `think=false` y liberación verificada, RAM mínima 4497510400 bytes, swap +95490048 y DIMM 45,25 °C. Los datos se conservan en [baselines/2026-12-23-gateway](../benchmarks/baselines/2026-12-23-gateway/).

El VM Ubuntu 24.04 aislado validó el backup SHA-256/SQLite, la migración del contenedor Qdrant sintético desde su estado previo de rollback, y una segunda ejecución completa con `ok=103 changed=0 failed=0`. El ensayo OpenWebUI verificó CA, autenticación, inventario y respuestas JSON/SSE a través de su API administrativa, con upstream sintético. Se verificaron TLS/Bearer y puertos privados desde el host en la LAN aislada del VM. El VM quedó detenido. La producción se desplegó desde el release detached `5.8-29e2ff7` en 192.168.1.39. Backup `gateway-5.8-29e2ff7` verificado, segunda convergencia sin cambios. El primer smoke fue cancelado por la guarda de recursos; el reintento posterior pasó con HTTP 200 y 100 % GPU. OpenWebUI verificó HTTPS desde su almacén de certificados. El propietario eligió añadir la conexión desde la administración de OpenWebUI después de instalar la CA. Pendiente comprobar desde otro cliente LAN físico.
