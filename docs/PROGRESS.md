# AI Lab · Registro de progreso

## 2026-12-22 (UTC) · Fase 4.4 completada en el GEEKOM

**Release activo:** `6cdcdc7` de `feat/ansible-hardening`, checkout detached `~/ai-lab-experiments/releases/4.4-6cdcdc7`. El checkout anterior `~/ai-stack` continúa en `1ea1e3d` y conserva `qdrant_storage/`; no actualizarlo durante la ventana de recuperación. El propietario autorizó la ventana y ejecutó `deploy.sh --resume` con la copia verificada `/var/backups/ai-lab/release-4.4-495aca7`. Tras resolver los dos problemas de apt/GPG descritos abajo, la primera aplicación quedó **`ok=121 changed=33 failed=0 skipped=28`** y la segunda **`ok=97 changed=0 failed=0 skipped=46`**, según los recaps compartidos por el propietario. El backup permaneció privado y se revalidó antes de migrar; no se repitió la quiescencia de la primera copia.

- Backend activo como usuario dinámico `ai-backend`, ejecutable `/opt/ai-lab/node/node-v26.15.1-linux-x64/bin/node`, mounts de solo lectura desde el release, no acceso directo a GPU ni Docker. HTTPS en la IP LAN, puerto 3000, CA local confiable, token Bearer. `/health` HTTP 200; `/chat` sin token o token incorrecto 401, token válido con cuerpo inválido 400 y modelo ausente 404. CA no confiable rechazada. Firewall propio activo (`Result=success`, `ExecMainStatus=0`), Ollama 127.0.0.1:11434 y Qdrant 127.0.0.1:6333; OpenWebUI en 8080, auth activa y signup deshabilitado. El propietario confirmó que OpenWebUI funciona correctamente.
- Ollama PID 134467, backend PID 136378; Docker conservó PID 1375 y OpenWebUI el ID `fc2c6234...` y volumen original. Qdrant nuevo `c7db9b4a...` usa el mismo bind `/home/jordi/ai-stack/qdrant_storage`; original `57fb7094...` se conserva detenido como `qdrant-pre-rebind` (no arrancarlo en paralelo). El único repo apt Docker activo es `docker.list` con clave original `docker.gpg` verificada; el duplicado generado quedó archivado en `/var/backups/ai-lab-apt-sources/`. Los cuatro health checks HTTP/HTTPS son 200.
- **Smoke ROCm real** a las 14:57 UTC, un único modelo `gemma4:e2b` (digest `7fbdbf8f5e45...`), contexto 4096, `think=false`, petición HTTPS autenticada, prompt sintético `Answer with exactly the word OK.`. Respuesta `OK` y un único `[DONE]`. Registro terminal: 16 tokens de prompt, 2 de salida, carga 3,778 s, TTFT visible 3,928 s, total Ollama 3,964 s, 48,83 tok/s generación y 287,10 tok/s prefill (muestra funcional mínima, no benchmark). `ollama ps` mostró 100% GPU y 7,7 GB; journal ROCm Radeon 890M `gfx1150`, 36/36 capas descargadas. Memoria disponible 5,1 GiB antes y 3,8 GiB durante; swap 385 → 565 MiB, DIMM 44,2 → 44,0 °C. Al cierre Ollama sin modelos residentes, memoria disponible 5,3 GiB; VM de ensayo apagada y proxy detenido.
- Seguridad: el bundle real permanece privado fuera de Git; únicamente archivos runtime se copiaron a `/etc/ai-lab`, no la clave CA. Distribuir la CA pública y token por canal protegido a clientes autorizados. Mantener el backup y contenedor original hasta aceptar el release y su recuperación. OpenWebUI mantiene HTTP en LAN restringida. No se borraron modelos, datos ni volúmenes.

**Estado:** fase 4 completada (instalación nueva y migración/rollback ensayados en VM, producción aplicada, convergencia sin cambios y smoke GPU correcto). Ansible se versiona como 0.3.0 en su changelog. Próximo incremento: fase 5, gateway TypeScript y contrato OpenAI, en rama independiente usando el release actual como referencia.

## 2026-12-22 (UTC) · Ventana 4.4: reanudación tras conflicto de fuente apt

El propietario aprobó la ventana y ejecutó el release `495aca7`. Preflight, copia quiescente real y credenciales pasaron (el procedimiento solo alcanzó Ansible tras completar esos pasos). La primera convergencia se detuvo en `base : Add Docker repository` por `Signed-By` incompatible entre `/etc/apt/sources.list.d/docker.list` (clave existente `/etc/apt/keyrings/docker.gpg`) y el archivo generado por la tarea `/etc/apt/sources.list.d/download_docker_com_linux_ubuntu.list` (`docker.asc`). Ambas claves tienen la misma huella oficial primaria. Los cuatro servicios recuperaron disponibilidad; PIDs Ollama/backend/Docker originales. La tabla AI Lab aún no se aplicó. La copia permanece en `/var/backups/ai-lab/release-4.4-495aca7`.

Corrección: detectar fuentes Docker activas antes de usar apt, conservar la válida existente (incluye formato deb822), archivar y desactivar exclusivamente el duplicado exacto conocido, verificar la huella de la clave y añadir repositorio únicamente si falta. Seis casos de regresión pasan, incluyendo la combinación exacta del host. `deploy.sh --resume` conserva la copia anterior, repite preflight y verifica los checksums antes de continuar. No se repite la interrupción de backup. La reanudación `452c7e8` archivó el duplicado y actualizó apt correctamente, pero GPG falló porque el root real no tenía `/root/.gnupg`. Se corrige con un directorio temporal privado, verificación sin importar la clave y limpieza del directorio. La huella verificada en ambos keyrings coincide.

## 2026-12-22 (UTC) · Fase 4.4: ensayo integral, recuperación y preparación de producción

**Rama:** `feat/ansible-hardening`, sobre `4f55137`. Se comprobó que el checkout en servicio `~/ai-stack` continúa en `1ea1e3d` y no se cambió. Datos iniciales: OpenWebUI ~1,1 GB, SQLite `quick_check=ok`, Qdrant ~20 KB, cero colecciones. Sin residencia Ollama. A raíz de consultar `/usr/sbin/lxc`, el wrapper de Ubuntu instaló automáticamente LXD snap 5.21.11; se informó al propietario, que autorizó explícitamente inicializar red NAT y almacenamiento de ensayo. Se crearon únicamente los recursos dedicados `ai-lab-44` (pool dir, red NAT `10.244.44.0/24`, perfil) y la VM `ai-lab-44-vm` Ubuntu 24.04.5, 2 vCPU/3 GiB/40 GiB, sin GPU ni mounts del host. La NAT resolvía DNS pero el TCP de salida directo expiraba; se usó un proxy HTTPS CONNECT temporal solo para la VM y dominios oficiales, sin reglas adicionales de firewall del host. Proxy cerrado y VM apagada al terminar, conservada para revisión.

- *Convergencia nueva*, commit `5e716b4`, ansible-core 2.16.3, colecciones fijadas, inventario `ansible/inventory.rehearsal.yml` protegido por comprobación de VM. Primera ejecución real `ok=106 changed=42 failed=0` (4m29s); segunda `ok=89 changed=0 failed=0`, PIDs de Ollama/backend/Docker e IDs de contenedores idénticos. Se instalaron los artefactos Node 26.15.1 y Ollama 0.20.5, imágenes y paquetes fijados, firewall nftables real y sandbox systemd. Se corrigió `ReadWritePaths` para el home de Ollama bajo `ProtectSystem=full`. Sin modelos cargados/descargados; OpenWebUI offline en ensayo.
- *Seguridad real*, cliente en la red del ensayo: HTTPS/health 200 con CA confiable, CA no confiable rechazada, `/chat` sin token 401, token válido con cuerpo inválido 400 y modelo ausente 404. OpenWebUI health 200; Ollama/Qdrant inaccesibles desde la LAN del ensayo y accesibles por loopback. Namespace de red externo a la subred dentro de la VM: UI y API bloqueadas. `DynamicUser=yes`, `PrivateDevices=yes`, `ProtectSystem=strict`, `NoNewPrivileges=yes` efectivos.
- *Migración y rollback*, commit `8c9531e`: simulación de la revisión original `1ea1e3d` (backend HTTP legado ejecutado con Node 26 en la VM), Ollama y Qdrant en escucha amplia y UI autenticada existente. Preflight privilegiado `nft -c` y certificado pasó. Copia quiescente real de datos e imágenes de ensayo (`/var/backups/ai-lab/rehearsal-4.4` dentro de VM, 2,0 GB), SHA-256 de nueve artefactos verificado y SQLite de la copia restaurada `quick_check=ok`. Migración desde release separado: `ok=113 changed=17 failed=0` (22s); Qdrant original guardado detenido como `qdrant-pre-rebind`, reemplazo en loopback con mismo bind/imagen. Segunda convergencia `ok=89 changed=0 failed=0`, PIDs e IDs idénticos. Rollback real recuperó el ID original Qdrant, HTTP antiguo, unidad original, cuatro endpoints HTTP 200, sin reiniciar Docker ni cambiar el ID OpenWebUI; reemplazo conservado detenido y tabla nft propia eliminada. No se restauró/alteró ningún ruleset ajeno ni se borraron volúmenes.
- **Producción:** se creó un bundle privado fuera de Git de CA local cifrada, certificado con SAN de la IP LAN y token aleatorio, verificado por OpenSSL, modos 0700/0600. No se instalaron credenciales ni se modificaron servicios del host. `ansible/DEPLOY.md` describe preflight privilegiado de lectura, copia consistente, instalación de credenciales, despliegue desde release detached y rollback. `ansible/maintenance/deploy.sh` revalida el preflight y exige `--apply`; `rollback.py` requiere confirmación. Tests de mantenimiento 4/4 y Node 26 29/29. Sintaxis Ansible 3 perfiles correcta. Pendiente ventana de producción aprobada, ejecución de sudo local por el propietario (requiere contraseña, no compartida), verificación real de clientes LAN y GPU E2B, y segunda convergencia en el GEEKOM. El rollback previo se ha ensayado completo en VM.

## 2026-12-22 (UTC) · Fase 4.3: seguridad y alcance de red

**Rama:** `feat/ansible-hardening`, sobre `935626d`. El propietario acordó OpenWebUI y API del backend accesibles en LAN IPv4, backend con HTTPS y token Bearer, Ollama y Qdrant solo loopback. Inventario previo: puertos 8080, 6333, 11434 y 3000 escuchaban en interfaces amplias; API pública de OpenWebUI confirmó `auth=true`, `enable_signup=false`; usuario del backend era la cuenta operadora con grupo Docker. No fue posible leer el firewall efectivo con sudo no interactivo (requiere contraseña).

- Backend: listener externo requiere token y TLS. Archivos de credenciales, SHA-256 y comparación de tiempo constante, autenticación antes de parseo/admisión, `/health` sin datos ni token. HTTP solo en loopback sin credenciales para desarrollo. Ansible usa la dirección IPv4 LAN, CA local confiable, valida SAN/IP y clave privada, protege archivos root-only y los entrega por systemd `LoadCredential`. Usuario dinámico con mounts de código/dependencias de solo lectura y sin socket Docker/GPU. El servicio Ollama conserva permisos GPU y almacenamiento, con protección de kernel/sistema y listener de loopback verificado después del reinicio.
- Qdrant: publicación futura en `127.0.0.1:6333`; la migración requiere `qdrant_rebind_existing=true`, revisión de backup y ventana de aplicación. Se conserva el bind, la imagen y la configuración del contenedor; se verifica la publicación final. OpenWebUI conserva volumen y credenciales, exige auth y signup cerrado. Se conserva HTTP de la interfaz web en LAN, el backend usa HTTPS. Para instalaciones nuevas las credenciales se obtienen mediante Vault; se documenta rotación del administrador y la clave de sesiones existente se preserva.
- Firewall: tabla dedicada `inet ai_lab_lan` con reglas IPv4 de interfaz/subred LAN, loopback y bloqueo de los otros accesos a puertos AI Lab; transacción nft sin tocar otras tablas. Servicio persistente con dependencias de Docker y backend; recarga sin detener dependientes. SSH verifica claves del host, modifica solo bloque gestionado, preserva otros aliases y permisos de home. Caché de facts en memoria, exclusiones de secretos/almacenamiento en Git y nuevas concesiones del grupo Docker explícitas.
- Validación: Node 26.15.1 `npm test` 29/29, incluidos restricción de listener, credenciales erróneas, autenticación antes de parsear, SSE original y HTTPS real con confianza/rechazo de certificado. CA desechable OpenSSL: SAN correcto aceptado, IP diferente rechazada y clave coincidente. `--syntax-check` en ambos perfiles Ansible. Renderizado aislado `/tmp/ai-lab-4.3-render.yml` dos veces (segunda `changed=0`); `ssh -G` confirma comprobación estricta, known_hosts real y parámetros de alias ajeno conservados. `systemd-analyze verify` sobre unidades renderizadas pasa. Guardas de lectura `/tmp/ai-lab-4.3-readonly.yml`: con migración deshabilitada falla como se esperaba, con flag habilitado únicamente en prueba de lectura `ok=10 changed=0`. La comprobación de nft en namespace desechable se bloqueó por `unshare: ... uid_map: Operation not permitted`; sudo no interactivo requiere contraseña. Queda pendiente validar nft con privilegios, compatibilidad del sandbox systemd en ejecución, CA/token de producción, backup/rebind de Qdrant y pruebas de red/GPU en fase 4.4. Al cierre los cuatro endpoints devolvieron HTTP 200 y los PIDs de Ollama (42738) y backend (42726) coincidían con el inicio. No se aplicaron reglas, unidades, credenciales ni cambios a los servicios activos.

## 2026-12-22 (UTC) · Fase 4.2: reconciliación e idempotencia

**Rama:** `feat/ansible-hardening`, continuación de 4.1 (`89ed2bc`). La referencia remota `main` seguía en `f052d84` al empezar. Inventario real: OpenWebUI en red host con volumen nombrado `open-webui`, URL Ollama loopback y puerto 8080. Qdrant en bridge con bind `/home/jordi/ai-stack/qdrant_storage` y puerto 6333. Ollama tenía el drop-in `override.conf`, escucha amplia, usuario en grupos video/render y los tres digests Gemma de referencia. Los roles comprueban estos recursos antes de iniciar contenedores existentes y se detienen si difieren, sin cambiar sus mounts ni credenciales.

- Ollama: drop-in parametrizado para un modelo y una inferencia, contexto 4096, residencia 5m, ROCm; flash attention y KV opcionales. Se preserva la unidad base existente. Inventario/digests antes y después de pulls opcionales; los modelos instalados coincidentes se omiten y los errores se propagan. Warmup configurable con HTTP real, salida de un token y omisión si ya hay modelo residente o falta el modelo objetivo. Los handlers recargan systemd antes de reiniciar.
- Backend: huellas de Node, manifest y lockfile para `npm ci`, huella de código y unidad renderizada para reinicio; estado saludable registrado después del HTTP 200. Docker/Qdrant/OpenWebUI/Ollama/backend usan comprobaciones HTTP específicas. La rotación de credenciales y los límites de red quedan para 4.3.
- Validación: sintaxis local/remota con ansible-core 2.16.3; playbook temporal de lectura `/tmp/ai-lab-4.2-readonly.yml` (solo inspecciones de contenedores/imágenes, versión, inventario y assertions) pasó con `ok=11 changed=0`; los tres digests Gemma coinciden. En `/tmp/ai-lab-4.2-backend-convergence.yml`, copia desechable del backend, Node 26.15.1 y `npm_config_offline=true`, dos ejecuciones de las tareas de huellas/dependencias: primera `changed=2`, segunda `changed=0`, handler simulado solo en la primera. Helper de warmup probado contra HTTP simulado: éxito, residente, ausente, HTTP 503, error de aplicación y terminal incompleto, seis casos correctos.
- Servicios activos conservados (Ollama PID 42738, backend PID 42726, IDs Docker iguales), Ollama sin modelos residentes al cierre. No se aplicaron unidades, configuración ni roles al host. Pendiente completar 4.3 y convergencia integral/despliegue autorizado en 4.4.

## 2026-12-22 (UTC) · Fase 4.1: versiones y runtime

**Rama:** `feat/ansible-hardening` desde `main` (`f052d84`). Node.js v26.15.1 LTS descargado desde nodejs.org y verificado por SHA-256, extraído en `/tmp/ai-lab-node26-test`. Con esa ruta al inicio de PATH, `npm ci --offline --omit=dev --no-audit --no-fund` y `npm test` pasan (23/23); arranque directo en puerto 13001 con `/health` HTTP 200 y cierre del proceso temporal. El servicio existente usa `/usr/bin/node` v20.20.2 y conserva el PID 42726 durante la revisión.

- Node versionado bajo `/opt/ai-lab/node`, versión de `.nvmrc`, checksum oficial x64/arm64, dependencias `libatomic1` y `xz-utils`, ejecución explícita de npm y systemd. Se preserva el Node del sistema.
- Imágenes Docker fijadas a los digests observados, paquetes Docker a las versiones instaladas y disponibles en la caché apt, colecciones `community.docker` 3.7.0 y `community.general` 8.3.0. Instalación nueva de Ollama AMD64 ROCm 0.20.5 mediante archivos oficiales con digests de la API de releases; la instalación existente se comprueba previamente.
- Ambos perfiles Ansible pasan `--syntax-check` con ansible-core 2.16.3. Inventario local válido. No se ha ejecutado convergencia ni aplicado el playbook al host. Pendiente fase 4.2 (reconciliación de servicios e idempotencia), 4.3 (seguridad) y 4.4 (ensayo de convergencia y despliegue acordado).

## 2026-12-22 (UTC) · Backend fiable (fase 3)

**Rama:** `fix/backend-streaming` desde `main` (`94206b9`, merge de los benchmarks compactos). Desarrollo en `~/ai-lab-experiments/backend`, Node.js 22.22.3 y Ollama 0.20.5. El checkout de producción no se ha actualizado ni reiniciado.

- El parser NDJSON conserva registros parciales y el estado UTF-8 entre chunks, procesa el último registro sin salto de línea y falla explícitamente ante registros inválidos, error upstream o final prematuro. Framing SSE correcto con modo texto compatible, modo JSON optativo, evento `metrics` estructurado y `[DONE]` solo al completar. La escritura espera `drain` y la desconexión/caducidad cancela el upstream y libera el lector y la cola.
- Selección por `model` opcional y variable `OLLAMA_MODEL` (fallback E4B según política de Ansible, sustituyendo el anterior `llama3` fijo). Admisión de tags locales, lista permitida opcional, límite 20 GiB de artefacto, 2 GiB de RAM disponible y reserva estimada de 2 GiB de VRAM en carga fría. Una solicitud activa y una espera FIFO por defecto; no se solicita carga si otro modelo está residente. Contexto 4096 y residencia 30s por defecto. La cola está limitada al proceso backend y la comprobación de Ollama es puntual. Las variables, cambios observables, errores y recuperación están documentados en [BACKEND.md](BACKEND.md).
- Las métricas se obtienen del registro terminal nativo; se separan recuentos, prefill, generación, carga, TTFT visible/pensamiento, cola, admisión y tiempo total del handler. Campos faltantes o tasas indefinidas se conservan como `null`.
- **Pruebas automatizadas:** `npm ci --offline --omit=dev --no-audit --no-fund` y `npm test` (23/23) con upstream HTTP simulado, incluidos UTF-8 byte a byte, JSON inválido, framing SSE, backpressure, terminal sin salto final, error HTTP, cancelación del cliente y de espera, deadline, contadores y admisión de memoria/modelo. Los benchmarks Python existentes se validan por separado.

- Se documentaron las funciones JavaScript y los contratos con JSDoc, comentarios de línea para la lógica relevante y separación visual de bloques. La convención se registra en `AGENTS.md` para sesiones futuras.
- Convención ampliada: funciones y callbacks usan arrow functions cuando no requieren sintaxis de generador ni `this` dinámico. Los 23 tests se organizan con `describe` y nombres Given/When/Then usando el `node:test` integrado; `npm test` volvió a pasar (23/23) tras el cambio.
- Migración a módulos ES nativos: imports/exports explícitos, extensiones `.js` en módulos locales y ejecución directa detectada mediante `import.meta.url`/`pathToFileURL`, sin depender de APIs experimentales. La base del proyecto ahora es Node.js 26 LTS, fijada en `.nvmrc`.
- La fuente oficial de Node.js marca 26 como LTS; el último parche consultado es v26.15.1. Esta máquina solo expone Node v22.22.3 en PATH, por lo que las pruebas de esta sesión aún no se han repetido bajo Node 26. No se instaló ni cambió el runtime global ni el servicio activo.

### Pruebas reales de integración (puerto 13000)

Se utilizó un backend temporal sobre loopback y E2B con `OLLAMA_KEEP_ALIVE=0`, contexto 4096, `think=false`; los servicios activos permanecieron disponibles. La guarda de la campaña del benchmark permaneció activa (mínimo 1 GiB RAM durante ejecución, crecimiento de swap ≤256 MiB, temperaturas según sensores). Un proxy HTTP transparente de prueba conservó los campos terminales del mismo request para comprobar los datos del backend. La solicitud del Qwen Q8 local de 36,90 GB obtuvo HTTP 422 antes de invocar generación. El prompt sintético `Answer with exactly the word OK.` devolvió `OK`, con un único `[DONE]`.

| Métrica | Ollama terminal | Backend |
|---|---:|---:|
| Prompt tokens | 16 | 16 |
| Tokens generados | 2 | 2 |
| Carga | 3655784112 ns | 3,655784112 s |
| Evaluación de prompt | 55457476 ns | 0,055457476 s |
| Generación | 41012093 ns | 0,041012093 s |
| Total nativo | 3840205838 ns | 3,840205838 s |
| TTFT visible | — | 3,802930131 s |
| Tiempo total handler | — | 3,848898971 s |

Los recuentos y duraciones coinciden exactamente tras convertir ns; la tasa de generación del ejemplo es 48,77 tok/s (solo dos tokens; no se usa como benchmark). La prueba final no registró crecimiento de swap; pico DIMM 44,75 °C, RAM disponible mínima 4,24 GiB. La prueba anterior del mismo procedimiento también pasó (76,3 MB de crecimiento de swap, bajo el umbral). En una prueba real independiente, desconectar tras el primer delta de una solicitud de lista larga provocó la liberación de E2B en el siguiente sondeo (259 ms observados, intervalo de 250 ms), sin crecimiento de swap. Se conservan aquí las métricas compactas; las pruebas automatizadas no requieren GPU.

**Estado:** listo para revisión de código. Siguiente fase de implementación: Ansible y seguridad, después de incorporar esta rama. El despliegue del backend requiere una ventana acordada e instrucciones de recuperación verificadas.

El cierre de la comparación de runtimes conserva en Git los [resultados compactos](../benchmarks/baselines/runtime-comparison.csv) y el [índice de campañas](../benchmarks/baselines/runtime-campaigns.csv). Los informes completos, logs, muestras y huellas por tensor están en el [commit de evidencia archivado](https://github.com/jfontdev/ai-lab/tree/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines). La rama `feat/llama-cpp-benchmarks-review` es la rama de integración; `feat/llama-cpp-benchmarks` conserva el archivo completo.

## 2026-12-22 (UTC) · Cierre de la comparación de runtimes Gemma 4

**Rama:** `feat/llama-cpp-benchmarks`. Comparación final con los paquetes llama.cpp fijados y Ollama 0.20.5, 24 GiB VRAM reportada y 7,4 GiB RAM general. Se conservan los pesos originales y las copias verificadas en `~/ai-lab-experiments`. Precondiciones: 657 GiB de disco libre, Ollama sin modelos residentes, 5,8 GiB de RAM disponible al comienzo y acceso efectivo a GPU.

### Compatibilidad de los tres tamaños

| Modelo | Vectores originales | Vectores corregidos | Tensores de texto verificados | GGUF bytes | SHA-256 derivado |
|---|---:|---:|---:|---:|---|
| E2B | 1/29 | 29/29 | 601 | 6178839072 | `dd5b0c84716c320785457ce17cb3368026c2538b3b28db290b88a1c72176e2e2` |
| E4B | 1/29 | 29/29 | 720 | 8620065312 | `a7e23f134676d5d9a6b8b47e1cab4defc78cb1b373e8302334dc4aa5e68096e4` |
| 26B | 1/29 | 29/29 | 658 | 16794512064 | `ccd667ff90c29fbfe4eb4d73f17d64e6cbcd9f1dffb4d9c7e9d8e02e1b6cc948` |

Auditorías y derivaciones: [E2B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-tokenizer-audit/audit.json), [E4B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-e4b-tokenizer-audit/audit.json), [26B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-26b-tokenizer-audit/audit.json), [verificación E4B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-gemma-e4b-native-derivation/verification.json) y [verificación 26B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-gemma-26b-native-derivation/verification.json). Pico DIMM durante las derivaciones E4B/26B de 46,75/46,0 °C y crecimiento máximo de swap de 65,91/0 MiB.

### Procedimiento de cierre

Añadido `--warm-repeats` a ambos ejecutores, con valor predeterminado 1, y `--disable-prompt-cache` a llama-server. El plan de repetición utiliza contexto 4096, una petición fría y tres calientes idénticas, objetivo 128 de entrada (139 tokens reales) y límite 64 de salida. La carga fría se mide una vez por campaña; la repetición de tres solicitudes calientes caracteriza la variación dentro de una misma residencia. La campaña de contexto usa E2B con 2292 tokens de entrada, 32 de salida y 4096/8192 de capacidad. El modo calidad usa los cinco casos de chat de una intervención. Se espera al DIMM ≤44,5 °C y a Ollama inactivo entre campañas, manteniendo las guardas existentes, y se conservan los intentos abortados. Los 24 tests automatizados iniciales han pasado. Los comandos se describen en [LLAMA_CPP.md](../benchmarks/LLAMA_CPP.md).

### Comparación de repetición caliente

Las 36 peticiones de los nueve ensayos completos tienen 139 tokens de entrada y 64 de salida, con el mismo texto y opciones de sampling. Los dos llama-server reutilizan 134 tokens en las tres repeticiones calientes. Ollama no devuelve el contador de caché. Los valores se calculan sobre las tres solicitudes calientes de cada ensayo; los picos de DIMM y VRAM abarcan todas las solicitudes.

| Modelo | Runtime | Mediana tok/s | Rango tok/s | Mediana TTFT ms | Rango TTFT ms | Pico DIMM °C | Pico VRAM GiB |
|---|---|---:|---:|---:|---:|---:|---:|
| E2B | [ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-e2b-ollama/summary.csv) | 24.82 | 24.78–24.91 | 240 | 225–257 | 46.00 | 7.22 |
| E2B | [vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-e2b-vulkan/summary.csv) | 26.75 | 26.75–26.76 | 60 | 60–60 | 47.50 | 1.73 |
| E2B | [rocm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-e2b-rocm/summary.csv) | 24.72 | 24.72–24.74 | 148 | 148–149 | 47.50 | 1.94 |
| E4B | [ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-e4b-ollama/summary.csv) | 12.98 | 12.96–12.99 | 275 | 263–275 | 52.50 | 9.64 |
| E4B | [vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-e4b-vulkan/summary.csv) | 13.53 | 13.53–13.53 | 136 | 135–138 | 51.50 | 3.23 |
| E4B | [rocm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-e4b-rocm/summary.csv) | 12.91 | 12.90–12.91 | 417 | 416–424 | 51.75 | 3.43 |
| 26B | [ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-26b-ollama/summary.csv) | 13.73 | 13.71–13.74 | 292 | 256–302 | 52.75 | 18.10 |
| 26B | [vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-26b-vulkan-retry/summary.csv) | 14.97 | 14.96–15.00 | 261 | 256–264 | 51.75 | 16.44 |
| 26B | [rocm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-26b-rocm/summary.csv) | 14.17 | 14.12–14.18 | 1553 | 1542–1561 | 52.00 | 16.65 |

El primer arranque 26B/Vulkan se detuvo por crecimiento de swap superior a 256 MiB (274,35 MiB); la [repetición](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-26b-vulkan-retry/metadata.json) completó las cuatro peticiones. El [intento inicial](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-repeated-26b-vulkan/metadata.json) queda registrado. Los valores de VRAM representan la memoria reportada por el driver y excluyen otras asignaciones en RAM/GTT. El resultado caliente de 26B con ROCm reproduce la TTFT elevada observada en la campaña inicial, pese a la reutilización de 134 tokens. Vulkan mantiene la mayor tasa de generación caliente para los tres modelos y la menor mediana TTFT caliente. En E2B y 26B la diferencia de generación frente a Ollama es aproximadamente 8–9 % y en E4B aproximadamente 4 %.

### Calidad y formato de salida

E4B: los cinco prompts de chat tienen el mismo hash renderizado y conteos de entrada/salida en los tres runtimes. Ollama y Vulkan devuelven exactamente el mismo texto en los cinco. ROCm difiere en la traza Python (`11` frente a `10`, ambas incorrectas), con 1/5 de puntuación estricta en los tres. Resultados [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-e4b-ollama/requests.jsonl), [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-e4b-vulkan/requests.jsonl), [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-e4b-rocm/requests.jsonl).

El ensayo 26B inicialmente expone `thought\n` al inicio de las respuestas de llama-server, mientras Ollama devuelve el contenido visible. El parser Gemma 4 de Ollama v0.20.5 elimina los bloques delimitados por `<|channel>` y `<channel|>` cuando `think=false`; la salida nativa de llama-server oculta los tokens de control de forma predeterminada. Se añade `preserved_tokens` para conservar únicamente estos dos marcadores y se filtran incrementalmente sus bloques. El contenido original se registra en `raw_output`; TTFT visible mide la primera emisión fuera del canal. La puntuación se aplica al contenido visible. La palabra `thought` en texto literal se conserva. Los 28 tests automatizados pasan, incluidos los marcadores fragmentados y el canal sin cierre. Fuentes: [parser Ollama](https://github.com/ollama/ollama/blob/v0.20.5/model/parsers/gemma4.go), [esquema llama-server](https://github.com/ggml-org/llama.cpp/blob/18e1bd7e513971330432b4d0f5b217cf5237dbc1/tools/server/server-schema.cpp). Se preserva el primer ensayo 26B como evidencia de la diferencia de formato.

La repetición con el filtro confirma que los cinco resultados 26B de ambos llama-server comienzan en bruto con `<|channel>thought\n<channel|>` y que el contenido visible queda correctamente separado. Los hashes de prompt y los conteos de entrada coinciden para los tres runtimes en los cinco casos. Vulkan difiere en la traza Python (`10` frente a `7`, ambas incorrectas), con 7 tokens de salida frente a 6. El primer intento 26B/Vulkan de la campaña de calidad se abortó al crecer el swap 280,54 MiB. El intento posterior y las dos campañas con filtro completaron todas las peticiones. Se conserva el [aborto](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-26b-vulkan/metadata.json) y los ensayos previos al filtro ([Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-26b-vulkan-retry/requests.jsonl), [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-26b-rocm/requests.jsonl)). Resultados con salida visible [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-26b-ollama/requests.jsonl), [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-channel-26b-vulkan/requests.jsonl) y [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-quality-channel-26b-rocm/requests.jsonl).

| Modelo | Ollama | Vulkan | ROCm | Casos con texto visible idéntico en los tres |
|---|---:|---:|---:|---:|
| E2B | 1/5 | 1/5 | 1/5 | 5/5 |
| E4B | 1/5 | 1/5 | 1/5 | 4/5 |
| 26B | 2/5 | 2/5 | 2/5 | 4/5 |

La puntuación evalúa cumplimiento estricto; las respuestas JSON correctas envueltas en Markdown reciben cero. Las diferencias de decode persisten con los pesos de texto y los conteos verificados, por lo que la equivalencia del tokenizer no garantiza respuestas idénticas en todas las condiciones. La muestra de cinco prompts no permite evaluar calidad general de un modelo.

### Capacidad de contexto y caché de E2B

Las 12 solicitudes de esta comparación conservan el hash de prompt `acfe5047d9…`, 2292 tokens de entrada y 32 de salida. Se modifica la capacidad de contexto de 4096 a 8192; llama-server ejecuta con `cache_prompt=false` y reporta `cache_n=0` en todas estas solicitudes. En Ollama permanece habilitada la reutilización habitual, con cantidad reutilizada desconocida. Las primeras peticiones ofrecen el contraste de prefill más cercano, aunque TTFT de Ollama incluye carga y la de llama-server excluye arranque.

| Contexto | Runtime | TTFT fría (s) | TTFT caliente (s) | Prefill frío (tok/s) | Gen. caliente (tok/s) | Pico VRAM (GiB) |
|---|---|---:|---:|---:|---:|---:|
| 4096 | [ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-context4096-e2b-ollama/summary.csv) | 7.004 | 0.254 | 809.9 | 23.73 | 7.217 |
| 4096 | [vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-context4096-e2b-vulkan/summary.csv) | 1.342 | 1.022 | 1710.6 | 22.83 | 1.736 |
| 4096 | [rocm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-context4096-e2b-rocm/summary.csv) | 1.208 | 1.076 | 1900.5 | 21.17 | 1.969 |
| 8192 | [ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-context8192-e2b-ollama/summary.csv) | 6.413 | 0.245 | 833.3 | 24.43 | 7.274 |
| 8192 | [vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-context8192-e2b-vulkan/summary.csv) | 1.246 | 1.023 | 1842.6 | 22.85 | 1.832 |
| 8192 | [rocm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-final-context8192-e2b-rocm/summary.csv) | 1.196 | 1.080 | 1918.6 | 21.16 | 2.069 |

El aumento de capacidad a 8K tiene escaso impacto medido en esta carga fija E2B; el pico VRAM sube aproximadamente 0,06 GiB en Ollama, 0,10 GiB en Vulkan y 0,10 GiB en ROCm. El prefill frío de llama-server supera el de Ollama en esta prueba, y el cache desactivado se confirma en ambas configuraciones. Las TTFT calientes de esta tabla tienen políticas de caché diferentes. Se mantiene una observación por capacidad y la caché del SO sin limpiar. El resultado demuestra viabilidad de 8K para esta carga E2B, sin demostrar rendimiento con 8K tokens efectivos ni viabilidad de ese contexto en E4B/26B.

### Decisión y cierre del incremento

- **Producción:** conservar Ollama ROCm como runtime operativo. Los servicios existentes han respondido HTTP 200 (Ollama, API Node.js, Qdrant y OpenWebUI). Ollama quedó sin modelos residentes y no quedan listeners de los servidores de prueba. No se modificaron servicios, modelos originales, drivers ni configuración privilegiada durante el incremento.
- **Alternativa experimental:** llama.cpp Vulkan es el candidato preferente para texto interactivo con los Gemma probados. Sus medianas calientes son 26,75/13,53/14,97 tok/s para E2B/E4B/26B, y menor TTFT que las otras dos alternativas en el ensayo corto. Para E2B largo, Ollama conservó mayor tasa de generación en el piloto de 128 tokens. Las cargas 26B/Vulkan cruzaron dos veces el límite de swap durante el arranque; las repeticiones terminaron con los límites intactos. Esto y la modalidad text-only justifican mantener el runtime alternativo en pruebas hasta validar estabilidad, integración y requisitos de visión/audio. ROCm de llama.cpp es viable, con TTFT caliente particularmente elevada en 26B.
- **Presupuesto:** contexto 4K de referencia, 8K validado para la carga fija E2B y 26B como máximo pesado probado. Un único modelo pesado residente, guardar los abortos y aplicar las guardas. Las cifras de VRAM se complementan con RAM/GTT; el límite efectivo depende de pesos, KV, buffers y actividad del equipo.
- **Límites de la decisión:** la fase de comparación inicial queda cerrada para Ollama ROCm y llama.cpp Vulkan/ROCm con los tres Gemma. Queda por evaluar Ollama Vulkan aislado, modelos nuevos, contextos largos efectivos, repeticiones de arranque y estabilidad prolongada, en ramas de evaluación adicionales. En esta fase no se realizaron cambios de despliegue. Los benchmarks y el corpus se reutilizan tras verificar compatibilidad de cada nuevo modelo, sin aplicar la adaptación Gemma indiscriminadamente.
- **Continuación:** rama `feat/llama-cpp-benchmarks-review` lista para revisión/merge. Siguiente incremento de implementación, `fix/backend-streaming` (fase 3), con pruebas de upstream simulado y sin afectar al servicio. La evaluación de modelos candidatos puede continuar como campaña independiente según el roadmap.

## 2026-12-22 (UTC) · Compatibilidad del tokenizer Gemma 4

**Rama:** `feat/llama-cpp-benchmarks`. Los artefactos grandes de prueba y el worktree se restauraron tras el reinicio en `~/ai-lab-experiments`, con los mismos paquetes llama.cpp 13548 y hashes de la campaña anterior. El checkout del servicio permanece independiente. Las comprobaciones de memoria inicial muestran 7,4 GiB de RAM general y Ollama sin modelos residentes.

- La diferencia de tokenización se reproduce a nivel de vocabulario, sin cargar los pesos en GPU. Ollama v0.20.5 etiqueta el GGUF con `tokenizer.ggml.model=llama`, aunque su implementación Gemma 4 utiliza BPE con normalización SentencePiece. llama.cpp 13548 interpreta esa etiqueta como SPM; su etiqueta `gemma4` activa BPE. En la copia de vocabulario se cambia exclusivamente ese metadato. Los 29 vectores de referencia del tokenizer de Ollama coinciden con la variante nativa (1/29 con la etiqueta original). El ejemplo `hello world` pasa de cuatro IDs a dos. Los cinco prompts literales del corpus también reproducen los conteos de Ollama obtenidos anteriormente (139, 139, 148, 573, 2302). Fuentes fijadas: [conversor Ollama](https://github.com/ollama/ollama/blob/v0.20.5/convert/convert_gemma4.go), [modelo Ollama](https://github.com/ollama/ollama/blob/v0.20.5/model/models/gemma4/model.go), [vectores de referencia](https://github.com/ollama/ollama/blob/v0.20.5/model/models/gemma4/tokenizer_reference_test.go), [llama-vocab.cpp](https://github.com/ggml-org/llama.cpp/blob/18e1bd7e513971330432b4d0f5b217cf5237dbc1/src/llama-vocab.cpp).
- La derivación E2B `--native-gemma-tokenizer` verifica los 601 tensores de texto, idénticos byte a byte, y confirma exactamente un cambio en el metadato indicado. SHA-256 del GGUF derivado `dd5b0c84716c320785457ce17cb3368026c2538b3b28db290b88a1c72176e2e2`; tamaño 6.178.839.072 bytes. Crecimiento máximo de swap 209,45 MiB (límite 256 MiB), pico DIMM 43,5 °C. El almacén original permanece intacto.
- `--explicit-token-ids` permite enviar los IDs sin BOS implícito a llama-server. El archivo instalado carece de plantilla de chat GGUF, por lo que `--gemma4-chat` reproduce la plantilla de una intervención de usuario de Ollama v0.20.5 con un BOS explícito. Las peticiones de Ollama usan `/api/chat` y los dos ejecutores guardan el hash del mensaje renderizado. `--quality-only` ejecuta las cinco pruebas del corpus versionado. Los 23 tests de Python pasan con las dependencias GGUF fijadas.
- Evidencia reproducible: [auditoría de vocabulario](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-tokenizer-audit/audit.json), [integridad del GGUF corregido](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-gemma-e2b-native-derivation/verification.json) y [procedimiento](../benchmarks/LLAMA_CPP.md).

### Comparación HTTP E2B corregida

Las 15 peticiones terminaron correctamente con los mismos hashes de texto, los mismos conteos de entrada y 128 tokens de salida por petición. Los dos llama-server produjeron hashes idénticos de las secuencias de IDs. Ollama no expone los IDs ni la cantidad de tokens recuperados de caché en este endpoint. El caso caliente reutilizó 134 de 139 tokens en ambos llama-server. La variante nativa y los IDs explícitos eliminan la discrepancia observada en la campaña anterior para E2B.

| Caso | Entrada (tokens) | Ollama tok/s | Vulkan tok/s | ROCm tok/s | Ollama TTFT s | Vulkan TTFT s | ROCm TTFT s |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Frío | 139 | 23,84 | 26,25 | 24,47 | 4,101 | 0,260 | 0,253 |
| Caliente | 139 | 24,66 | 26,51 | 24,48 | 0,245 | 0,059 | 0,147 |
| 128 | 148 | 24,59 | 26,49 | 24,43 | 0,368 | 0,171 | 0,187 |
| 512 | 573 | 24,27 | 25,99 | 23,60 | 1,158 | 0,473 | 0,399 |
| 2048 | 2302 | 23,10 | 22,05 | 20,31 | 2,840 | 1,143 | 1,147 |

Arranque llama-server antes de la primera petición: Vulkan 2,008 s y ROCm 0,753 s. Ollama incluye su carga on-demand en TTFT. La VRAM reportada por amdgpu alcanzó 7,23 GiB, 1,74 GiB y 1,98 GiB respectivamente. La memoria compartida también incluye GTT y RAM, por lo que estos valores no representan toda la ocupación de los procesos. Pico DIMM 52,25 °C, 53,75 °C y 54,25 °C. Se esperó a una lectura DIMM de 45,5 °C o inferior y Ollama sin modelos residentes entre campañas. Se mantiene una repetición por condición, con page cache del SO sin limpiar. Los resultados favorecen la TTFT de llama.cpp y la generación de Vulkan para prompts cortos en este piloto. En el prompt largo Ollama obtiene mayor tasa de generación. La selección definitiva depende de repeticiones, calidad y los perfiles E4B/26B.

Resultados: [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-http-e2b-corrected-ollama/summary.csv), [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-http-e2b-corrected-vulkan/summary.csv), [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-http-e2b-corrected-rocm/summary.csv).

### Paridad de calidad en chat E2B

Se completaron los cinco casos de calidad en cada runtime. Los hashes de la plantilla renderizada, los conteos de entrada (59, 53, 70, 119, 70), los conteos de salida (3, 32, 2, 30, 5) y el texto de las respuestas coinciden en los tres runtimes. El primer intento Ollama se abortó durante la carga por 273,61 MiB de crecimiento de swap, sobre el límite de 256 MiB. Se conservó el intento y la repetición terminó correctamente tras comprobar la recuperación térmica y ausencia de modelos residentes.

| Caso | Esperado | Respuesta de los tres runtimes | Puntuación estricta |
|---|---|---|---:|
| Lógica ES | 33 | 28 | 0 |
| Extracción JSON | Objeto JSON | Objeto correcto dentro de bloque Markdown | 0 |
| Traza Python | 5 | 6 | 0 |
| RAG con respuesta | Objeto JSON | Objeto correcto dentro de bloque Markdown | 0 |
| RAG sin respuesta | DESCONOCIDO | DESCONOCIDO | 1 |

Puntuación estricta 1/5 en cada uno. Los dos objetos JSON contienen los valores correctos, pero incumplen el formato exigido. Esta prueba pequeña comprueba paridad y cumplimiento de instrucciones; no mide calidad general ni permite extrapolar a otros modelos. Los runtimes producen respuestas idénticas en los cinco casos con temperatura 0, lo que respalda la compatibilidad de la variante E2B comprobada.

Resultados: [Ollama, repetición](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-chat-e2b-corrected-ollama-retry/requests.jsonl), [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-chat-e2b-corrected-vulkan/requests.jsonl), [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-chat-e2b-corrected-rocm/requests.jsonl), [aborto Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-22-chat-e2b-corrected-ollama/metadata.json).

**Siguiente incremento:** reproducir la variante nativa y la paridad de tokenizer en E4B y 26B, repetir comparaciones frío/caliente con las mismas condiciones de seguridad y caracterizar caché y contexto. La compatibilidad comprobada es específica de E2B, Ollama v0.20.5 y llama.cpp 13548. No se ha actualizado ningún servicio.

## 2026-12-21 (UTC) · Comparación HTTP de Ollama y llama.cpp

**Estado:** validada una comparación HTTP inicial de las nueve combinaciones de los tres Gemma y los tres runtimes. `llama_http.py` usa un `llama-server` temporal (loopback, un slot y 4096 de contexto), con arranque y cierre del proceso controlados, SSE incremental, tiempos nativos, tokenización y muestreo de memoria/temperatura. La discrepancia de tokenización entre Ollama y llama.cpp permanece como cuestión a resolver antes de una comparación estricta de prefill. Los benchmarks de generación y TTFT se conservan como mediciones de peticiones con texto idéntico y sus correspondientes conteos reales.

- Se utiliza el mismo corpus sintético de fase 1, con hash de cada prompt que permite contrastar su identidad. El ejecutor Ollama admite `--raw` para omitir la plantilla de chat. Se fijaron temperatura 0, semilla 42, top_k 64, top_p 0,95, min_p 0, repeat_penalty 1, 12 hilos y batch 512. llama.cpp usa además ubatch 512, KV f16, offload 99, flash attention off y mmap. Se mantienen los GGUF derivados verificados y la versión llama.cpp 13548. El ejecutor llama-server guarda los tokens de entrada como SHA-256 de su secuencia de IDs y el conteo real, y calcula generación/prefill con los campos de timing nativos convertidos a ns. El campo `timings.cache_n` representa tokens de prompt recuperados de caché, a diferencia de `tokens_cached`, que describe el contenido del slot. El resultado conserva los campos originales.
- Se completaron cinco peticiones de E2B en cada uno de los tres runtimes. La comparación corta de E4B y 26B priorizó las dos peticiones frío/caliente, tras un aborto por DIMM en la tercera petición E4B/Vulkan (55 °C) y otro por swap al arrancar 26B/Vulkan (262,34 MiB de crecimiento). Ambos se preservan. Se redujo la longitud de las campañas y se esperó al enfriamiento, con límite DIMM intacto. 26B/Vulkan completó la repetición. Se corrigió también la comprobación de puerto para permitir conexiones `TIME_WAIT` de una instancia anterior y se mantuvo el API en 127.0.0.1. No hubo dos modelos de prueba ejecutándose simultáneamente.

### Resultados HTTP con el mismo texto

Comparación del prompt inicial (frío) y su repetición literal (caliente), una ejecución por condición. Los dos llama-server comparten la secuencia de IDs tokenizados (154 tokens); Ollama con `raw` informa 139 tokens para el mismo texto en los tres Gemma. Los modelos generaron 128 tokens salvo la primera petición de 26B/Vulkan, que terminó con 38. La tabla muestra generación caliente y TTFT caliente para mayores garantías de igualdad del límite de generación. La carga fría en Ollama entra en TTFT; en llama-server se mide el tiempo previo de arranque del servidor por separado.

| Modelo | Runtime | Gen. caliente (tok/s) | TTFT caliente (s) | TTFT primera petición (s) | Arranque server (s) |
|---|---|---:|---:|---:|---:|
| E2B | Ollama ROCm | 24,75 | 0,248 | 4,645 | incluido |
| E2B | llama.cpp Vulkan | 26,37 | 0,062 | 0,339 | 1,757 |
| E2B | llama.cpp ROCm | 24,49 | 0,171 | 0,258 | 0,791 |
| E4B | Ollama ROCm | 12,89 | 0,270 | 4,877 | incluido |
| E4B | llama.cpp Vulkan | 13,37 | 0,137 | 0,498 | 2,259 |
| E4B | llama.cpp ROCm | 12,79 | 0,498 | 0,522 | 1,005 |
| 26B | Ollama ROCm | 13,65 | 0,268 | 8,113 | incluido |
| 26B | llama.cpp Vulkan | 14,79 | 0,272 | 1,068 | 5,546 |
| 26B | llama.cpp ROCm | 14,00 | 2,012 | 1,720 | 7,858 |

El 26B/ROCm presenta TTFT alto incluso al reutilizar 149 tokens en la repetición, que debe caracterizarse con más repeticiones. La cache de disco y la temperatura inicial variaron entre ejecuciones y no se limpió la caché del SO. Los valores se usan como piloto comparativo, sin extrapolar una elección definitiva del backend.

E2B completó también las tres entradas variadas (texto idéntico):

| Objetivo | Runtime | Entrada real (tokens) | Salida real (tokens) | Gen. tok/s | TTFT s |
|---|---|---:|---:|---:|---:|
| 128 | Ollama | 148 | 128 | 24,76 | 0,364 |
| 128 | Vulkan | 161 | 79 | 26,65 | 0,155 |
| 128 | ROCm | 161 | 128 | 24,45 | 0,222 |
| 512 | Ollama | 573 | 128 | 24,37 | 1,158 |
| 512 | Vulkan | 622 | 118 | 26,01 | 0,366 |
| 512 | ROCm | 622 | 118 | 23,71 | 0,468 |
| 2048 | Ollama | 2302 | 128 | 23,17 | 2,851 |
| 2048 | Vulkan | 2495 | 128 | 21,53 | 1,288 |
| 2048 | ROCm | 2495 | 128 | 20,30 | 1,302 |

Los dos llama-server reportaron hashes de tokenización idénticos en todos los cinco casos E2B. La longitud de salida puede acabar antes del límite por EOS. Es necesario tener en cuenta estas diferencias de longitud, además de las diferencias entre tokenizers, al comparar velocidades. El caso largo indica una TTFT menor para ambos llama-server, con una generación más lenta que Ollama para el texto de referencia. Los resultados no demuestran que los logits o la ejecución interna sean equivalentes.

### Investigación del tokenizer

En E2B se realizó una prueba ligera con un único token de salida y distintos textos simples. Los resultados de la repetición ampliada fueron:

| Texto literal | Ollama tokens | llama.cpp tokens |
|---|---:|---:|
| `hello` | 1 | 1 |
| `hello` repetido 128 veces | 128 | 128 |
| `hello world` repetido 256 veces | 512 | 1024 |
| `hello` repetido 512 veces | 512 | 512 |
| `hello` repetido 2048 veces | 2048 | 2048 |

Se pueden obtener recuentos iguales con entradas controladas, aunque la igualdad del conteo no demuestra identidad completa de los IDs. Para el `hello` repetido 2048 veces, TTFT fue 1,969 s en Ollama y 0,736 s en llama.cpp/Vulkan, con 512 tokens de caché conocidos en llama.cpp y caché desconocida en Ollama. Evitar el análisis de tasa de generación en estos probes: el intervalo de un único token puede ser nulo o despreciable. El ejecutor actualizado registra `generation_tps=null` para ese caso. Los registros de la primera prueba conservan sus tiempos originales y no se usan como mediciones de throughput.

### Evidencias y continuación

- Resultados E2B [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-e2b-ollama/summary.csv), [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-e2b-vulkan/summary.csv) y [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-e2b-rocm/summary.csv).
- E4B [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-e4b-ollama-short/summary.csv), [Vulkan, intento parcialmente completado](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-e4b-vulkan-short/summary.csv) y [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-e4b-rocm-coldwarm/summary.csv).
- 26B [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-26b-ollama-coldwarm/summary.csv), [Vulkan, repetición](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-26b-vulkan-coldwarm-retry/summary.csv), [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-26b-rocm-coldwarm/summary.csv) y [aborto inicial Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-http-26b-vulkan-coldwarm/metadata.json).
- Probes ampliados [Ollama](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-tokenizer-e2b-ollama-expanded/summary.csv) y [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-tokenizer-e2b-vulkan-expanded/summary.csv). Los probes iniciales también se conservaron. Los scripts se probaron con datos sintéticos, incluyendo mapeo de timings y SSE. [Procedimiento](../benchmarks/LLAMA_CPP.md).
- Los cuatro endpoints de producción siguen devolviendo HTTP 200 y conservan sus PID. Ollama vuelve a estar sin modelos residentes y no quedan listeners de prueba en 18081/18082. RAM disponible ~5,9 GiB, swap residual ~1,0 GiB y DIMM 47 °C al comprobar al final. No hubo cambios de configuración en los servicios existentes.
- Próximos experimentos: identificar por qué las implementaciones del tokenizer divergen para texto ordinario, contrastar plantillas chat y calidad en vez de comparar solamente los prompts literales, y preparar un corpus de prefill de conteo controlado con prefijos variables y estados de caché explícitos. Medir repeticiones con enfriamiento entre grupos. La selección de runtime y la evaluación de MiniCPM5, Muse Glimmer 1.5, Inkling 2 Mini y sucesores de Qwen siguen pendientes de estas comprobaciones y de sus requisitos de memoria.

## 2026-12-21 (UTC) · Gemma 4 text-only y comparación inicial de backends

**Estado:** resuelta la incompatibilidad de los GGUF combinados. Las tres copias de texto están verificadas y las seis combinaciones (Vulkan/ROCm × E2B/E4B/26B) completaron el microbenchmark. Falta comparar la API HTTP de llama.cpp con el corpus y el contexto de la referencia Ollama y repetir los microbenchmarks bajo condiciones térmicas equivalentes.

- Se utiliza el lector/escritor GGUF upstream del mismo commit `18e1bd7e513971330432b4d0f5b217cf5237dbc1` y entorno virtual aislado (NumPy 2.2.6, PyYAML 6.0.2). El extractor `derive_gemma_text.py` copia los descriptores y metadatos de los tres modelos auditados, filtra los tensores de audio, visión y proyección y verifica nombres, tipos, dimensiones, byte order, alineamiento y SHA-256 de cada tensor. Los pesos cuantizados permanecen idénticos y el archivo original se verifica contra su digest del manifiesto Ollama. No se modifican los blobs originales, ni se incluyen GGUF en Git.
- Los intentos iniciales de E2B y E4B alcanzaron el límite de crecimiento de swap mientras se copiaban o verificaban sus pesos. Se conservaron las copias parciales completas y los informes de aborto. La revisión de la verificación utiliza lecturas acotadas por bloques con los mappings liberados y permite reanudar sin reescribir los pesos. La posterior escritura por bloques de 4 MiB permitió derivar y verificar el 26B de principio a fin, con crecimiento máximo de swap de 8,73 MiB durante la derivación. Se conservaron las evidencias del aborto y reanudación. Los 16 tests del ejecutor, extracción, integridad, selección de modelo y watchdog pasaron.
- El selector de llama-bench acepta tags explícitos de modelos presentes en el registro local y comprueba su manifiesto, el único tensor layer GGUF y el presupuesto de memoria. El informe de derivación sigue restringido a los tres Gemma cuyo formato se ha auditado. Para Muse Glimmer, futuros Qwen y otros modelos se reutilizarán corpus, métricas y guardas tras comprobar compatibilidad de cada GGUF con el runtime.

| Modelo | Tensores de texto verificados | GGUF derivado (GB) | SHA-256 del archivo derivado |
|---|---:|---:|---|
| E2B | 601 | 6,179 | `bb5e66a06d3a8f53b913012625d333edb8b3fffe11139904e94df2554fdd1bea` |
| E4B | 720 | 8,620 | `7138a1041458ccdfc44aa0aedddd226a87af166896d2ff60f225d645f5893b6c` |
| 26B | 658 | 16,795 | `3318bd754df1683409a2afe608107a969519b81a0ddd53d5da1d680dcd120f28` |

Informes con las huellas individuales: [E2B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-e2b-text-derivation/verification.json), [E4B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-e4b-text-derivation/verification.json), [26B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-26b-text-derivation/verification.json). Reproducir el entorno y los comandos desde [LLAMA_CPP.md](../benchmarks/LLAMA_CPP.md).

### Microbenchmarks de Gemma 4

Mismos GGUF derivados por modelo en ambos runtimes, commit de llama.cpp idéntico, 12 hilos CPU, batch/ubatch 512, KV f16, flash attention desactivada, offload solicitado 99 capas y mmap. Una repetición tras el warmup interno, `pp512`, `tg128` y `pg512,128`. Todos los modelos tuvieron actividad GPU (97–100%) y se ejecutaron de uno en uno.

| Modelo | Backend | pp512 (tok/s) | tg128 (tok/s) | pg512,128 (tok/s) | Pico VRAM (GiB) | Pico DIMM °C |
|---|---|---:|---:|---:|---:|---:|
| E2B | [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-e2b-text-vulkan/bench.json) | 2279,85 | 25,63 | 119,51 | 2,08 | 47,75 |
| E2B | [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-e2b-text-rocm/bench.json) | 2297,96 | 23,84 | 110,81 | 2,33 | 51,50 |
| E4B | [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-e4b-text-vulkan/bench.json) | 836,18 | 12,96 | 58,75 | 3,53 | 51,75 |
| E4B | [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-e4b-text-rocm-retry/bench.json) | 880,35 | 12,57 | 57,98 | 3,81 | 53,50 |
| 26B | [Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-26b-text-vulkan/bench.json) | 396,40 | 14,88 | 61,92 | 16,50 | 53,25 |
| 26B | [ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-gemma-26b-text-rocm/bench.json) | 439,11 | 14,31 | 60,19 | 16,77 | 54,25 |

Vulkan genera ligeramente más rápido en estas seis observaciones (E2B +7,5%, E4B +3,1%, 26B +4,0% frente a ROCm). ROCm procesa los prompts sintéticos más rápido en los tres. En E4B se registró offload 43/43 y buffer CPU_Mapped de 5376 MiB además de 525 MiB CPU y ~2829,7 MiB GPU; en 26B, 31/31 capas, ~16001,4 MiB GPU y 577,5 MiB CPU. E2B no incluyó el registro detallado de capas en la primera ejecución. La asignación de los pesos difiere de Ollama (incluidos los componentes multimodales originales), por lo que la VRAM observada y las tasas de microbenchmark se deben interpretar junto con memoria mapeada, tamaño de KV y las condiciones del test. Las tasas HTTP previas de Ollama a 4K no son directamente equivalentes a `llama-bench` con tokens sintéticos. Se requiere una comparación HTTP y repeticiones antes de elegir un runtime.

El primer E4B ROCm se detuvo al alcanzar 55 °C de DIMM, se conservó el intento y la repetición tras enfriamiento terminó dentro del mismo umbral. El guard incluye el `temp1_max` anunciado por el sensor SPD. Los 26B tuvieron aumentos máximos de swap por ejecución de ~189 MiB (Vulkan) y ~160 MiB (ROCm), dentro del límite de 256 MiB. Se introdujeron intervalos de enfriamiento entre ensayos. Ollama volvió a `/api/ps` vacío y los cuatro endpoints de producción devolvieron HTTP 200 con PID de servicios iguales. El swap residual al terminar era aproximadamente 1 GiB, con 5,9 GiB de RAM disponible.

**Siguiente incremento:** servidor llama.cpp aislado y adaptador HTTP para aplicar exactamente el corpus de fase 1, con contexto 4096, opciones de sampling y TTFT. Verificar previamente plantilla, tokenizer y equivalencia de texto en las dos implementaciones. Comparar mediana/variabilidad y considerar el tiempo de enfriamiento entre ensayos. Ampliar la evaluación posterior a otros modelos mediante manifiestos y parámetros configurables, y mantener los originales de Ollama.

## 2026-12-21 (UTC) · Fase 2, validación inicial de llama.cpp

**Estado:** binarios Vulkan y ROCm de la misma revisión preparados y ejecutados en Radeon 890M. Control común Llama 3 con microbenchmark satisfactorio en ambos. La carga directa de los tres Gemma combinados de Ollama falla en llama.cpp por los tensores multimodales adicionales. Siguiente incremento, preparar una copia de texto compatible y verificar igualdad de los tensores de texto, conservando los originales.

- Confirmadas las fusiones de las PR #4 y #5 en `origin/main`, commit `f002193af738a0030701bd07489cb74774e3cf90`. Worktree independiente `/tmp/ai-lab-llama-cpp-benchmarks` en rama `feat/llama-cpp-benchmarks`. Checkout activo del servicio conservado.
- CMake 3.28.3 y GCC/G++ 13.3 disponibles. No se detectaron headers Vulkan ni compilador glsl/shaderc ni un SDK ROCm de sistema. Se encontraron artefactos precompilados del **mismo commit upstream llama.cpp `18e1bd7e513971330432b4d0f5b217cf5237dbc1` (build 13548)**. El binario Vulkan procede de [upstream b13548](https://github.com/ggml-org/llama.cpp/releases/tag/b13548), compilado con GNU 11.4.0, y el ROCm `gfx1150` del proyecto [Lemonade b1413](https://github.com/lemonade-sdk/llamacpp-rocm/releases/tag/b1413), compilado con Clang 24.0.0 y runtime ROCm incluido. Esta alternativa evita instalar SDKs o alterar drivers. Descarga y SHA-256 verificados (30 MB y ~726 MB comprimidos respectivamente). Instrucciones y hashes en [LLAMA_CPP.md](../benchmarks/LLAMA_CPP.md). Binarios separados en `/tmp/ai-lab-llama-runtime-18e1bd7`.
- El propietario autorizó agregar `jordi` a `render` y `video`. `sudo -n` requirió contraseña, por lo que el propietario ejecutó `sudo usermod -aG render,video jordi` en su terminal y confirmó la ejecución. Verificados ambos grupos vía `id jordi`. La sesión existente usa `sg render -c '...'` para obtener acceso efectivo de lectura/escritura a `/dev/dri/renderD128` y `/dev/kfd`. La enumeración con estos permisos pasó en los dos runtimes. Vulkan `Vulkan0` Radeon 890M RADV GFX1150, UMA, fp16, int dot, `KHR_coopmat`, 28348 MiB de presupuesto; ROCm `ROCm0` Radeon 890M gfx1150, 24576 MiB, wave size 32. Antes del cambio ambos devolvían cero dispositivos. Datos de grupos y pruebas sin reiniciar servicios ni cambiar drivers, BIOS, kernel o unidades systemd.
- Nuevo [wrapper llama_bench.py](../benchmarks/llama_bench.py) con resolución del GGUF local, selección GPU explícita, comprobación de memoria y residencia, bloqueo compartido con el benchmark Ollama, watchdog que termina únicamente el proceso de prueba, y conservación de métricas, muestras y logs. Se usa el GGUF directamente desde el almacenamiento de Ollama, en lectura, sin duplicar ni descargar modelos.

### Compatibilidad de los GGUF Gemma

Los tres manifiestos hacen referencia a una única capa de modelo GGUF. Se comprobaron los nombres de tensores leyendo únicamente la cabecera GGUF v3 y la tabla de descriptores, sin modificar los pesos. Los cargadores de llama.cpp rechazan la discrepancia entre el total de tensores del archivo y los que ha obtenido su cargador de texto.

| Modelo | SHA-256 capa GGUF del manifiesto | Total / consumidos | Adicionales por prefijo |
|---|---|---|---|
| E2B | `4e30e2665218745ef463f722c0bf86be0cab6ee676320f1cfadf91e989107448` | 2012 / 601 | `a.` 749, `v.` 658, `mm.` 4 |
| E4B | `4c27e0f5b5adf02ac956c7322bd2ee7636fe3f45a8512c9aba5385242cb6e09a` | 2131 / 720 | `a.` 749, `v.` 658, `mm.` 4 |
| 26B | `7121486771cbfe218851513210c40b35dbdee93ab1ef43fe36283c883980f0df` | 1014 / 658 | `v.` 355, `mm.` 1 |

El número exacto de tensores adicionales de audio, visión y proyección coincide con la diferencia observada en cada error `done_getting_tensors: wrong number of tensors`. Se registraron los tres intentos fallidos en [E2B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-llama-e2b-vulkan/metadata.json), [E4B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-llama-e4b-vulkan/metadata.json) y [26B](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-llama-26b-vulkan/metadata.json). El fallo es del cargador/artefacto, antes del cálculo de inferencia. Se ensayó Vulkan y no se repitió la misma carga incompatible en ROCm (mismo commit del cargador).

### Comparación inicial de GPU mediante Llama 3

Como control común, `llama3:latest` 8B Q4_0, GGUF de capa `sha256:6a0746a1ec1aef3e7ec53868f220ff6e389f6f8ef87a01d77c96807de94ca2aa` (4.653.375.488 bytes según llama-bench en ambos). Se solicitó offload 99 capas y se observó 100% de ocupación GPU. Ajustes idénticos: batch/ubatch 512, 12 hilos CPU, KV f16, mmap, flash attention deshabilitada, una repetición medida tras warmup interno. Test `pp512`, `tg128` y `pg512,128` sintéticos (sin plantilla de chat). La tabla compara exclusivamente las dos implementaciones de llama-bench con los mismos pesos y commit, no la tasa HTTP de Gemma medida en fase 1.

| Backend | pp512 (tok/s) | tg128 (tok/s) | pg512,128 (tok/s) | Pico VRAM (GiB) | CPU / GPU máximas °C |
|---|---:|---:|---:|---:|---|
| Vulkan RADV | 443,15 | 9,19 | 41,35 | 4,60 | 66,13 / 68 |
| ROCm gfx1150 | 431,21 | 9,09 | 40,55 | 4,84 | 70,13 / 70 |

Ambas pruebas completaron en aproximadamente 36 s con una repetición. Vulkan fue ~2,8% superior en prefill y ~1,1% en generación para este microbenchmark puntual. El tamaño muestral y la diferencia entre toolchains impiden seleccionar backend ganador. [Datos Vulkan](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-llama3-vulkan-retry/bench.json) y [datos ROCm](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-llama3-rocm/bench.json). La primera ejecución Vulkan con Llama 3 fue abortada por incremento de 267,05 MiB de swap durante carga, antes de inferencia (VRAM ~193 MiB, GPU ocupación 0%). Se conserva [el intento abortado](https://github.com/jfontdev/ai-lab/blob/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines/2026-12-21-llama3-vulkan/metadata.json). La repetición posterior a ROCm completó sin superar el mismo umbral de 256 MiB por petición, con máximos de incremento de 59,1 MiB (ROCm) y 20,7 MiB (Vulkan). No se aumentaron límites ni se limpió el swap.

### Estado final y siguiente incremento

- RAM disponible 5,8 GiB y swap residual 858 MiB tras extracción de paquetes y pruebas (198 MiB inicialmente). Todos los modelos de prueba se ejecutaron secuencialmente y `/api/ps` vacío. Ollama, backend y Docker siguen activos. Sensor DIMM 55,5 °C al terminar, por encima de su umbral anunciado de 55 °C (alarma HIGH). Se suspendieron pruebas adicionales para recuperar condiciones térmicas. En la comprobación final DIMM volvió a 45,2 °C, swap 857 MiB, OpenWebUI healthy, Qdrant activo y los cuatro endpoints HTTP 200. Los PID 1353, 2166 y 1352 de Ollama, backend y Docker permanecen iguales. Los diez tests existentes del ejecutor Ollama pasaron. No se modificaron servicios ni se borraron datos.
- Preparar un GGUF derivado de texto a partir del E2B existente en un directorio de experimentos. Revisar herramientas de GGUF y confirmar equivalencia byte a byte de cada tensor de texto, manteniendo el blob Ollama original. Si funciona, extender a E4B y 26B dentro del presupuesto de memoria y documentar las huellas de los artefactos derivados. Comparar primero microbenchmarks puros y posteriormente HTTP con `llama-server` aislado usando el corpus, los límites y semánticas de métricas de fase 1. Para las campañas sostenidas incorporar muestreo DIMM, que no estaba en el watchdog original. La elección de backend sigue pendiente de pruebas comparables con Gemma y repeticiones.

## 2026-12-21 (UTC) · Campaña repetida y cierre de la referencia Ollama/ROCm

**Estado:** completada la referencia reproducible de fase 1 en los tres Gemma instalados. Siguiente fase, comparación de runtimes en un entorno aislado con los mismos pesos y condiciones. La calidad exploratoria y las limitaciones de caché se conservarán como parte de la interpretación.

- Publicadas las ramas `docs/local-inference-audit` (`1ea1e3d`) y `feat/inference-benchmarks` (`d2b3201`) en `origin`, con autorización del propietario y comprobación de los 14 archivos añadidos respecto de `main`. No se detectaron patrones de credenciales en el material publicado. La rama `main` conserva su commit `72012c7` y el checkout de producción permanece en la rama documental.
- Campaña 15:59:29–16:16:03 UTC (16 min 33 s) desde el worktree de benchmarks en `d2b3201`. Ollama 0.20.5, ROCm, contexto 4096, temperatura 0, semilla 42, `think: false`, 128/256 tokens máximos, tres repeticiones de cada longitud y límite de generación en caliente. Cada modelo tuvo 25 peticiones (una fría, una repetición literal caliente, 18 de rendimiento y cinco de calidad). **75/75 completadas sin error de ejecución**, 3983 muestras y 39 grupos. Se verificaron 54 peticiones de rendimiento repetidas, sus registros terminales, los digests de los modelos frente al inventario local y las huellas SHA-256 del código y corpus. El journal confirma ROCm y offload 36/36, 43/43 y 31/31 capas en E2B, E4B y 26B.
- [Metadata](../benchmarks/baselines/2026-12-21-repeated/metadata.json), [peticiones brutas](../benchmarks/baselines/2026-12-21-repeated/requests.jsonl), [muestras](../benchmarks/baselines/2026-12-21-repeated/samples.jsonl), [CSV](../benchmarks/baselines/2026-12-21-repeated/summary.csv) y [estadísticas por grupo](../benchmarks/baselines/2026-12-21-repeated/groups.json). El ejecutor y corpus son idénticos a los de la campaña corta.

### Rendimiento reproducible de generación y prefill

La tabla muestra la mediana de tres repeticiones por combinación. Para generación se incluye desviación estándar muestral (±). La longitud corresponde a los tokens efectivamente reportados por Ollama, idénticos entre los tres Gemma. Todas las peticiones de rendimiento alcanzaron el límite de generación (`done_reason=length`).

| Modelo | Tokens entrada | Gen. 128 (tok/s) | Gen. 256 (tok/s) | TTFT 128 / 256 (s) | Prefill reportado 128 / 256 (tok/s) |
|---|---:|---:|---:|---|---|
| E2B | 157 | 24,724 ± 0,008 | 24,577 ± 0,029 | 0,371 / 0,365 | 867,35 / 864,94 |
| E2B | 582 | 24,393 ± 0,017 | 24,240 ± 0,017 | 1,135 / 1,144 | 610,32 / 610,33 |
| E2B | 2311 | 23,204 ± 0,033 | 23,101 ± 0,025 | 2,846 / 2,842 | 869,35 / 871,02 |
| E4B | 157 | 12,871 ± 0,010 | 12,767 ± 0,006 | 0,534 / 0,521 | 455,65 / 457,79 |
| E4B | 582 | 12,670 ± 0,001 | 12,587 ± 0,008 | 2,058 / 2,050 | 312,53 / 312,54 |
| E4B | 2311 | 11,950 ± 0,009 | 11,908 ± 0,010 | 4,884 / 4,891 | 492,44 / 492,76 |
| 26B | 157 | 13,594 ± 0,002 | 13,406 ± 0,007 | 1,251 / 1,225 | 210,32 / 210,59 |
| 26B | 582 | 13,038 ± 0,013 | 12,912 ± 0,005 | 5,995 / 5,927 | 105,82 / 107,13 |
| 26B | 2311 | 11,560 ± 0,005 | 11,494 ± 0,004 | 14,187 / 14,207 | 169,38 / 169,65 |

El número de tokens de entrada efectivos y el límite de generación son constantes en cada grupo. La desviación máxima en generación es 0,033 tok/s y en TTFT es 0,079 s, evidencia de estabilidad entre las tres repeticiones bajo estas condiciones. El archivo `groups.json` incluye los extremos y la dispersión de cada métrica.

Ninguna de las 75 respuestas incluyó `prompt_eval_cached_count` (Ollama 0.20.5). Se registra `prefill_basis=reported-count-cache-unknown` y el prefill de la tabla es la tasa calculada con el contador reportado. Los prompts variados limitan el prefijo común, pero no garantizan la ausencia completa de caché. La comparación posterior de prefill puro deberá controlar mejor esta condición, incluyendo el microbenchmark de llama.cpp y su recuento de tokens procesados. Las latencias TTFT y métricas de generación corresponden a peticiones reales.

### Carga y latencia (un ensayo por estado en esta campaña)

| Modelo | Carga fría (s) | TTFT frío (s) | Carga caliente (s) | TTFT caliente mismo prompt (s) |
|---|---:|---:|---:|---:|
| E2B | 3,436 | 3,718 | 0,196 | 0,243 |
| E4B | 4,124 | 4,556 | 0,195 | 0,280 |
| 26B | 6,893 | 8,143 | 0,194 | 0,574 |

El prompt frío y su repetición literal caliente tienen 148 tokens. El runner estaba descargado al comenzar cada modelo, con la caché de páginas del SO en condiciones normales. Las cargas del 26B registradas en las tres campañas fueron 53,11 s (piloto), 26,35 s (campaña corta) y 6,89 s (repetida). La variación de la caché de archivos y las condiciones de carga no fueron controladas, por lo que estos tres tiempos se conservan como observaciones de estados distintos. No se aplicó ningún ajuste de inferencia entre las campañas.

### Recursos, temperatura y calidad

| Modelo | Pico VRAM (GiB) | Mín. RAM disponible (GiB) | Máx. CPU / GPU °C | Pico sensor PPT (W) | Máx. aumento swap por petición (MiB) | Calidad estricta |
|---|---:|---:|---|---:|---:|---:|
| E2B | 7,230 | 3,219 | 86,13 / 68 | 55,02 | 0 | 1/5 |
| E4B | 9,648 | 2,965 | 86,13 / 67 | 55,06 | 0 | 1/5 |
| 26B | 18,148 | 3,030 | 87,25 / 67 | 56,03 | 85,92 | 2/5 |

Contadores globales del host (muestreo de ~250 ms). PPT procede del sensor de amdgpu, no de un medidor de consumo de pared. No hubo abortos por los umbrales de RAM, VRAM, temperatura o tiempo. Durante el 26B aumentó el swap, quedó un incremento residual de ~84 MiB tras la campaña (de ~125 MiB a ~208 MiB tras estabilizarse), con ~5,1 GiB de RAM disponible al final. El sensor DIMM pasó de 44,2 °C antes a 52,0 °C al terminar y mostraba `ALARM (HIGH)` en ambas lecturas (umbral anunciado 55 °C, crítico 85 °C). No se muestreó su pico durante la ejecución. Conviene incluir el sensor de DIMM en futuras campañas sostenidas y mantener la vigilancia térmica, sin cambiar las protecciones existentes.

Las respuestas de los cinco casos de calidad fueron idénticas a las de la campaña corta. E2B y 26B extrajeron correctamente los datos JSON, pero con fences Markdown que incumplen el formato estricto. E4B devolvió el nombre equivocado en la extracción, y los tres devolvieron el RAG con fuente correcta dentro de fences. Solo el 26B resolvió el cálculo, ninguno acertó el trazado de código y los tres respondieron correctamente a la abstención RAG. No se generó razonamiento separado. El conjunto prueba cumplimiento de instrucciones, extracción y errores concretos, y requiere ampliación antes de usarlo como criterio general de calidad. La variación posterior de `think` y la salida estructurada `format` debe medirse por separado.

### Conclusiones de fase 1 y decisiones

- E2B es el perfil de mayor velocidad en estos ensayos, con 23,10–24,72 tok/s y ~7,23 GiB de VRAM. E4B queda en 11,91–12,87 tok/s con ~9,65 GiB de VRAM. El 26B queda en 11,49–13,59 tok/s con ~18,15 GiB de VRAM. Son tasas de generación de los grupos de rendimiento (medianas), no tasas extremo a extremo.
- A 128 tokens de salida, al pasar de 157 a 2311 de entrada, la generación baja aproximadamente un 6,1% en E2B, 7,2% en E4B y 15,0% en 26B. El 26B genera ligeramente más rápido que E4B en contexto corto, pero su TTFT de 14,19 s a 2311 tokens es casi tres veces el del E4B (4,88 s). El tamaño de pesos, el coste del procesamiento de entrada y la latencia perceptible son factores importantes para el routing posterior.
- La GPU utiliza ROCm con todas las capas offloaded. Durante el ensayo se comprobó capacidad de operar establemente a 4K con un solo modelo. Mantener el límite de presupuesto de memoria y no extrapolar la estabilidad a contextos mayores sin medición.
- Al finalizar, `/api/ps` vacío. Aunque la última muestra de metadata aún marcó VRAM ocupada durante la liberación de buffers, el contador volvió posteriormente a 194,8 MiB, igual al inicio. Ollama, backend y Docker mantienen los mismos PID, OpenWebUI healthy y Qdrant activo, y todos los checks HTTP 200. No se modificaron servicios, modelos, configuración, drivers ni datos.
- Los resultados de la referencia están listos para comparar con otra implementación. Siguiente incremento propuesto: inventariar toolchain y permisos GPU, elegir una revisión reproducible de llama.cpp con soporte de Gemma 4, construir de manera aislada y ensayar inicialmente un único GGUF con Vulkan y ROCm. Cualquier instalación o ajuste privilegiado se acordará previamente. Usar corpus, perfiles y límites de memoria existentes; añadir microbenchmarks y una comparación HTTP separada con estados de caché explícitos.

## 2026-12-21 (UTC) · Ejecutor de benchmarks y validación de fase 1

**Estado:** ejecutor reproducible implementado y validado con una campaña corta real. Pendiente completar la campaña estadística 128/256 con tres o más repeticiones por combinación antes de seleccionar una configuración o runtime ganador.

- Auditoría anterior guardada en commit local `1ea1e3dde18d4bf73c370033a26976f44e31523b`, rama `docs/local-inference-audit`. Desarrollo y pruebas en rama `feat/inference-benchmarks`, worktree `/tmp/ai-lab-inference-benchmarks` aislado de `~/ai-stack`, que sigue siendo el directorio del servicio de producción.
- Nuevo [ejecutor Python](../benchmarks/run.py), [corpus versionado](../benchmarks/cases.json), [instrucciones](../benchmarks/README.md) y [tests](../benchmarks/test_run.py). Dependencias Python estándar, sin instalaciones, descargas de modelos o cambios de servicios. El ejecutor mide NDJSON con reloj monotónico y registro terminal, watchdog de memoria/temperatura/tiempo/carga durante la petición, estado de residencia, resultados JSONL y CSV, y mediana/dispersión por grupo. Pasaron diez tests del cliente simulado que cubren fragmentación UTF-8/NDJSON, errores, ausencia de cierre, timeout/abortos antes de headers, competencia de modelos, retención y scoring.
- Campaña real de 15:46:03 a 15:50:09 UTC (unos 247 s). Ollama 0.20.5, ROCm, contexto 4096, temperatura 0, semilla 42, `think: false`, 128 tokens máximos, una repetición por combinación. Secuencia por modelo: carga fría, repetición literal caliente, tres prompts variados de longitud objetivo 128/512/2048, cinco casos de calidad. Total 30/30 peticiones completadas, 991 muestras de recursos. Se verificó `offloaded 36/36`, `43/43` y `31/31` capas a GPU para E2B, E4B y 26B respectivamente en el journal de la sesión.
- Datos conservados en [metadata.json](../benchmarks/baselines/2026-12-21-quick/metadata.json), [requests.jsonl](../benchmarks/baselines/2026-12-21-quick/requests.jsonl), [samples.jsonl](../benchmarks/baselines/2026-12-21-quick/samples.jsonl), [summary.csv](../benchmarks/baselines/2026-12-21-quick/summary.csv) y [groups.json](../benchmarks/baselines/2026-12-21-quick/groups.json). Las huellas de código y corpus verificadas coinciden con los archivos del ejecutor. El commit base registrado en metadata antecede a la implementación, la identidad exacta del ejecutor se verifica con su SHA-256 `ff720e6fee5b1238ae8c061c06c4094e0f563e2cea0729b13b4d3e316ef346be`.

### Resultados de la campaña corta

Tasas de generación y latencias de una única petición en cada condición. El prompt frío y su repetición caliente tienen 148 tokens según el runtime. Los tres casos variados tienen 157, 582 y 2311 tokens respectivamente para los tres modelos. El runtime emitió 128 tokens y `done_reason=length` en todas las peticiones de rendimiento. El estado frío se refiere a runner sin cargar, con la page cache del SO en estado normal.

| Modelo | Carga fría (s) | TTFT frío (s) | TTFT caliente mismo prompt (s) | TTFT 157 / 582 / 2311 tokens (s) | Gen. 157 / 582 / 2311 (tok/s) |
|---|---:|---:|---:|---|---|
| E2B | 11,65 | 11,92 | 0,25 | 0,37 / 1,15 / 2,85 | 24,72 / 24,35 / 23,20 |
| E4B | 14,00 | 14,49 | 0,27 | 0,54 / 2,05 / 4,90 | 12,86 / 12,65 / 11,94 |
| 26B | 26,35 | 27,54 | 0,57 | 1,25 / 6,05 / 14,25 | 13,60 / 13,04 / 11,55 |

Tasas prefill a 157/582/2311 tokens basadas en el contador reportado por el runtime: E2B 868,68/606,45/868,72; E4B 454,87/312,39/491,63; 26B 203,67/105,03/168,49 tok/s. Ollama 0.20.5 no devolvió `prompt_eval_cached_count` en ningún registro. No se conoce con certeza la fracción de tokens reutilizados: el ejecutor etiqueta estas tasas `reported-count-cache-unknown`. La tasa de prefill de la repetición literal se infla por la caché probable (hasta 3398,09 tok/s en E2B), por lo que hay que usar las latencias y los contadores brutos e instrumentar la caché antes de comparar prefill entre motores. El TTFT frío del 26B ha bajado frente al piloto anterior (56,02 s); sin control de la caché del SO, esta observación no implica una optimización aplicada. En esta campaña se observó 13,60 tok/s en el prompt corto variado y 11,55 tok/s en 2311 tokens de entrada, evidencia inicial del efecto del contexto efectivo.

| Modelo | Pico VRAM (GiB) | Mín. RAM disponible (GiB) | CPU / GPU °C máx. | Aumento máx. swap por petición (MiB) | Calidad estricta |
|---|---:|---:|---|---:|---:|
| E2B | 7,226 | 3,365 | 85,13 / 66 | 0 | 1/5 |
| E4B | 9,646 | 3,132 | 84,38 / 66 | 1,83 | 1/5 |
| 26B | 18,148 | 3,125 | 86,38 / 66 | 0 | 2/5 |

En calidad, todos acertaron la abstención RAG. El 26B acertó también el cálculo básico. Los tres fallaron la interpretación del pequeño programa Python (salida esperada `5`). En extracción de JSON y RAG con fuente, los tres devolvieron objetos entre fences Markdown a pesar de pedir JSON puro; la puntuación estricta cuenta esos casos como fallos de formato. E2B y 26B acertaron los valores internos de ambos objetos; E4B acertó los valores del RAG y devolvió `name: notebooks` en vez de `Lina` en extracción. La prueba deliberadamente usa texto libre, sin el parámetro Ollama `format` de salida restringida. Cinco casos, modo sin razonamiento y una sola ejecución son insuficientes para clasificar la inteligencia general. En fases siguientes ampliar el corpus, medir el modo de razonamiento y contrastar salida JSON con esquema explícito.

Los picos y mínimos corresponden a muestras globales del host. RAM disponible volvió a ~5,02 GiB al finalizar y el swap residual creció ~1,83 MiB respecto del inicio. La API devolvió `/api/ps` vacío y, tras la liberación de buffers, VRAM ocupada volvió a 194,8 MiB. Ollama y backend conservaban PID 1353 y 2166, Docker y ambos contenedores seguían activos y los cuatro endpoints devolvieron HTTP 200. Las 30 peticiones terminaron dentro de los límites de recursos; CPU llegó a 86,38 °C en el 26B, por lo que debe mantenerse vigilancia térmica en campañas largas.

### Continuación

1. Ejecutar campaña con `--repeats 3 --limits 128 256` durante un periodo sin otros clientes de inferencia. Analizar medianas, dispersión, el recuento real del tokenizer y las condiciones de cache hit. Medir carga fría adicional de ser necesario, sin vaciar la page cache del SO.
2. Planificar comparación entre Ollama/llama.cpp y ROCm/Vulkan utilizando el corpus, opciones y resultados como referencia. Verificar los requisitos del entorno aislado y solicitar aprobación de cambios privilegiados antes de actuar.
3. Ampliar los casos de calidad e incluir una medición explícita del modo de razonamiento y extracción JSON con esquema, además de RAG de referencia.

## 2026-12-21 (UTC) · Auditoría inicial y línea base

**Estado:** fase 0 completada. Próximo incremento, fase 1 de [ROADMAP.md](ROADMAP.md), con benchmarks repetibles en una rama independiente. Las conclusiones son una fotografía del equipo en esta fecha.

- Repositorio `jfontdev/ai-lab`, rama de partida `main`, commit `72012c79d39003f3eeef07ae746465425bbc8662` («Merge pull request #3 from jfontdev/fix/start_openwebui_container»). Árbol limpio al inicio, sincronizado con la referencia local `origin/main`; no se realizó fetch remoto. Rama creada `docs/local-inference-audit` sobre ese commit.
- `docs/ai-lab.md` describe AI Lab 0.2.0; `ansible/CHANGELOG.md` declara Ansible 0.2.1. `package.json` tiene su versión propia, 1.0.0. No hay tags Git locales.
- Cambios de esta sesión limitados a `AGENTS.md`, `docs/ROADMAP.md` y este registro en la rama de documentación. Se consultó el host sin sudo, se hicieron tres peticiones acotadas a los modelos existentes con `keep_alive: 0` y se validó sintaxis de Ansible. Sin despliegues, reinicios, descargas de pesos o cambios de configuración, drivers, firmware ni datos persistentes de los servicios.

### Diagnóstico resumido

1. **ROCm funciona.** Ollama 0.20.5 detecta la Radeon 890M como `gfx1150` y ha descargado todas las capas de los tres Gemma Q4_K_M probados a GPU. La referencia actual del 26B es 13,70 tokens/s de generación en un único ensayo de contexto 4K. TTFT de 56,02 s con runner frío, dominado por 53,11 s de carga. El histórico de ~10 tokens/s de `docs/ai-lab.md` carece de parámetros suficientes para comparar directamente.
2. **Presupuesto de memoria restrictivo.** De los 32 GB físicos, el kernel expone solamente 7,37 GiB como RAM general. amdgpu reporta 24 GiB de VRAM dedicada a la iGPU y ~3,68 GiB de ventana GTT. La suma de presupuestos del runtime no representa RAM física adicional. El 26B en Q4 alcanzó 18,12 GiB de VRAM, con 3,37 GiB de RAM general disponible como mínimo en el muestreo. Cargar varios modelos o pesos Q8 grandes elevaría considerablemente el riesgo de presión de memoria.
3. **Vulkan pendiente de ejecución real.** RADV y el backend Vulkan de Ollama están presentes, pero Ollama tiene Vulkan desactivado; la enumeración con el usuario actual falla y no hay SDK ROCm de sistema ni binarios `llama-*` disponibles en PATH. Resolver acceso y dependencias con aprobación antes de la comparación.
4. **Cuellos de botella a cuantificar.** Carga en frío y prefill (especialmente 26B) ya aparecen en el piloto. La GPU comparte DRAM con CPU y el ancho de banda probable de DDR5 limita la generación, pero no se midió ancho de banda, frecuencia sostenida ni throttling; deben validarse estas hipótesis. Las arquitecturas MoE, densas y con capas repetidas pueden tener costes muy diferentes para un mismo tamaño de pesos.
5. **Drift operativo.** La configuración actual de Ollama, los mounts y la red de OpenWebUI, los puertos de Qdrant y Node difieren de los roles o la documentación. Es prioritario inventariar y reconciliar antes de ejecutar el playbook contra producción; un mount distinto puede hacer que OpenWebUI arranque con un directorio de datos vacío.
6. **Backend y red.** El proxy tiene bugs de framing, métricas y cancelación, y selecciona Llama 3 independientemente de la política Gemma. Los cuatro endpoints escuchan en interfaces amplias; deben acordarse las redes/clientes legítimos antes de restringir el acceso.

### Hardware y sistema operativo

Mediciones de reposo sobre las 15:13 UTC, uptime de unos 12 minutos, carga media 0,06 / 0,12 / 0,16. GB y GiB se mantienen diferenciados (los tamaños de catálogo pesan en GB decimales; la memoria del kernel en GiB).

| Componente | Evidencia local |
|---|---|
| Equipo | DMI GEEKOM A9 Max, BIOS 0.22 |
| CPU | AMD Ryzen AI 9 HX 370, 12 núcleos / 24 hilos, AVX2 y AVX-512, boost habilitado, gobernador `performance` |
| GPU | PCI `1002:150e`, `c6:00.0`, driver `amdgpu`, Radeon 890M `gfx1150` según Ollama |
| Memoria física | 32 GB DDR5-5600 según propietario; velocidad/timings y ajustes de BIOS no consultados directamente |
| RAM del SO | `MemTotal=7726736 kB` (7,37 GiB), `MemAvailable=5362572 kB` (5,11 GiB) |
| Swap | `/swap.img`, 4 GiB; 8 KiB usados antes de pruebas |
| VRAM amdgpu | `mem_info_vram_total=25769803776` bytes (24 GiB), `mem_info_vis_vram_total` igual, 194,8 MiB en uso en reposo |
| GTT amdgpu | 3956088832 bytes (~3,68 GiB), ~46,6 MiB utilizados en reposo |
| VRAM ROCm/Ollama | Al iniciar informó 27,7 GiB totales y 27,5 GiB disponibles; coincide aproximadamente con VRAM dedicada + GTT del driver. Usar ambos orígenes para medir y evitar interpretar el total ROCm como memoria dedicada adicional. |
| Gestión de energía GPU | `power_dpm_force_performance_level=auto`, `gpu_busy_percent=0` en reposo |
| Disco | NVMe WPBSN4M8-1TGP, 953,9 GiB, raíz ext4 sobre LVM 936 GiB, 666 GiB libres, 26% ocupado |
| SO/kernel | Ubuntu 24.04.4 LTS, `6.17.0-1023-oem` x86_64 |
| Firmware | paquete `linux-firmware` 20240318.git3b128b60-0ubuntu2.27 |
| GPU userspace | `libdrm-amdgpu1` 2.4.125-1ubuntu0.1~24.04.1; Mesa Vulkan 25.2.8-0ubuntu0.24.04.1, libvulkan1 1.3.275.0-1build1; ICD RADV anuncia API 1.4.318 |
| Temperaturas en reposo | CPU Tctl 41,5 °C; GPU edge 38 °C; SSD 42,9 °C; DIMM medido 43 °C; GPU PPT 6 W |

La reserva visible de VRAM es consistente con una gran asignación de UMA a la iGPU. Su origen exacto en BIOS o firmware no se verificó. Alterar esta asignación exige aprobación y una evaluación específica; por ahora es posible trabajar dentro del presupuesto actual.

### GPU, runtimes y Ollama

- El usuario de systemd `ollama` pertenece a `video` y `render`; existen `/dev/kfd` y `/dev/dri/renderD128`. El usuario interactivo `jordi` no pertenece a dichos grupos y la comprobación de acceso efectivo de lectura/escritura a ambos dispositivos falló.
- El log de arranque de Ollama detectó `library=ROCm compute=gfx1150`, `driver=70226.1`, `type=iGPU`, `VMM: no`, y `/usr/local/lib/ollama/rocm/libggml-hip.so`. El warmup E4B registró `offloaded 43/43 layers to GPU`. La matriz de AMD también incluye el HX 370/gfx1150 en ROCm 7.2.1; verificar los requisitos de OS/kernel y SDK para una instalación independiente. [Matriz AMD](https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/compatibility/compatibilityryz/native_linux/native_linux_compatibility.html).
- `/usr/local/lib/ollama/vulkan/libggml-vulkan.so`, loader Vulkan y `/usr/share/vulkan/icd.d/radeon_icd.json` existen. El log de Ollama indica `OLLAMA_VULKAN=false` (soporte experimental deshabilitado en esta versión). Se probó el ICD RADV desde el usuario de la sesión a través de `ctypes` llamando a `vkCreateInstance` (éxito, 0) y `vkEnumeratePhysicalDevices` (error -3, 0 dispositivos). La causa candidata son los permisos de dispositivo ya observados. No se ha comprobado Vulkan bajo la identidad del servicio ni se ha probado inferencia con Vulkan. [Documentación de GPU de Ollama](https://docs.ollama.com/gpu).
- `rocminfo`, `rocm-smi`, `amd-smi`, `vulkaninfo`, `llama-cli`, `llama-bench`, `llama-server` no están en PATH y `/opt/rocm` no existe; no se detectó instalación de paquetes ROCm independiente. Las bibliotecas embebidas de Ollama sí funcionan. Verificar toolchain/SDK antes de intentar compilar llama.cpp.

Configuración efectiva de Ollama 0.20.5, extraída con valores permitidos de systemd y del log de arranque (no se reproducen otros valores de entorno).

| Parámetro | Valor observado |
|---|---|
| Unidad | `/etc/systemd/system/ollama.service`, drop-in `/etc/systemd/system/ollama.service.d/override.conf` |
| `OLLAMA_HOST` | `0.0.0.0:11434` |
| `OLLAMA_MODELS` | `/usr/share/ollama/.ollama/models` |
| `OLLAMA_NUM_PARALLEL` / `OLLAMA_MAX_QUEUE` | 1 / 512 |
| `OLLAMA_MAX_LOADED_MODELS` | 0 (automático) |
| `OLLAMA_CONTEXT_LENGTH` | 0 (automático); log `default_num_ctx=32768` por VRAM detectada |
| `OLLAMA_KEEP_ALIVE` | 5m |
| `OLLAMA_FLASH_ATTENTION` / `OLLAMA_KV_CACHE_TYPE` | false / vacío (default del runtime) |
| `OLLAMA_GPU_OVERHEAD` | 0 B |
| `OLLAMA_VULKAN` | false |
| Warmup | Unidad enabled; oneshot `Result=success`, 15:00:44–15:01:39 UTC; inactiva al terminar; descargó el E4B al expirar el keep-alive |

El contexto por defecto de 32K es un coste potencial de KV/buffers elevado. Durante el warmup E4B se registró KV de 692 MiB, mientras que en el piloto con 4K fue de 224 MiB; el 26B a 4K usó 880 MiB de KV. Medir contexto, tiempo y memoria antes de fijar valores globales o habilitar flash attention/KV cuantizada. El tamaño de la KV depende de la arquitectura, los tipos de datos y el contexto, entre otros parámetros.

### Inventario de modelos instalados

Consulta local `GET /api/tags` y `ollama list`. Se conservan todos los tags. Las filas de Qwen3.6 tienen el mismo digest de manifiesto (dos nombres del mismo contenido); no se presupone espacio duplicado en disco. Todos figuran como GGUF. Las tres variantes Gemma constituyen el control de referencia. El identificador completo se recoge en el bloque siguiente.

| Tag | Tamaño (GB) | Parámetros API | Cuantización |
|---|---:|---|---|
| `gemma4:e2b` | 7,162 | 5,1B | Q4_K_M |
| `gemma4:e4b` | 9,608 | 8,0B | Q4_K_M |
| `gemma4:26b` | 17,988 | 25,8B | Q4_K_M |
| `llama3:latest` | 4,661 | 8,0B | Q4_0 |
| `gemma-4-26B-A4B-it-Q8_0.gguf:latest` | 26,860 | 25,2B | Q8_0 |
| `Qwen3.6-35B-A3B-Q8_0:latest` y `Qwen3.6-35B-A3B-Q8_0.gguf:latest` | 36,903 | 34,7B | Q8_0 |

```text
gemma4:e2b 7fbdbf8f5e45a75bb122155ed546e765b4d9c53a1285f62fd9f506baa1c5a47e
gemma4:e4b c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb
gemma4:26b 5571076f3d70050487b26b341705799e0ab29b808164f90d20d4cf84f699d251
llama3:latest 365c0bd3c000a25d28ddbf732fe1c6add414de7275464c4e4d1c3b5fcb5d8ad1
gemma-4-26B-A4B-it-Q8_0.gguf:latest 3cbb80331b2b3e415765e1a19f252df869f5b6c915fa950117fcb5c3b862551a
Qwen3.6-35B-A3B-Q8_0:latest / .gguf:latest 7bb56d98eef3c6a81193152b683333eef444a2cb46af9e6d9ca92ba8961890ed
```

`gemma4:26b` es el tag real de la variante MoE documentada como `gemma4:26b-moe`. Los conteos de parámetros de Ollama para E2B/E4B proceden del artefacto (la denominación de Gemma utiliza parámetros efectivos). Los modelos Q8 pesados se posponen y permanecen instalados; el Qwen3.6 Q8 supera por sí solo la RAM física nominal y el Gemma Q8 queda por encima de los 24 GiB de VRAM dedicada.

### Prueba piloto de rendimiento local (15:17–15:19 UTC)

Ollama existente, API directa `/api/generate`, ROCm, contexto por solicitud 4096, temperatura 0, semilla 42, razonamiento desactivado (`think: false`), límite 96 tokens, `stream: true`, `keep_alive: 0`. Un ensayo por modelo en orden E2B, E4B, 26B. `/api/ps` estaba vacío inicialmente y se comprobó vacío entre ensayos; el runner se descargó al final de cada solicitud. La caché del SO está en su estado normal y no se controló. Sin peticiones concurrentes propias. El cliente leyó NDJSON por líneas con reloj monotónico, registró los datos del último registro y tomó muestras de RAM, swap, VRAM/GTT, ocupación y temperaturas cada 250 ms a través de sysfs. Se comprobó el margen de memoria al arrancar y se dejó prevista la interrupción durante streaming si RAM disponible baja de 1 GiB, el swap aumenta más de 256 MiB desde el inicio del ensayo o temperatura muestreada llega a 90 °C. Son límites utilizados para esta prueba breve, no ajustes persistentes.

Prompt exacto, compartido por los tres modelos:

> Explica en español, en tres párrafos breves, cómo funciona la memoria compartida de una GPU integrada y cómo afecta a la inferencia de modelos de lenguaje. Incluye un ejemplo concreto.

| Modelo | Prefill tok/s | Generación tok/s | Carga (s) | TTFT visible (s) | Total cliente (s) | Capas GPU |
|---|---:|---:|---:|---:|---:|---|
| E2B | 100,21 | 24,81 | 12,55 | 13,14 | 17,04 | 36/36 |
| E4B | 48,37 | 12,91 | 14,22 | 15,32 | 22,79 | 43/43 |
| 26B | 19,35 | 13,70 | 53,11 | 56,02 | 62,76 | 31/31 |

Los tres contaron 49 tokens de prompt y 96 de salida, terminaron por `length` y no emitieron tokens de razonamiento en campo separado. TTFT de primer fragmento generado y de primer fragmento visible coinciden. No se puntuaron las respuestas truncadas ni se midió rendimiento de calidad o a contexto largo. El 26B resulta ligeramente más rápido que E4B en esta generación concreta; no permite concluir que siempre lo sea.

Campos brutos del registro terminal (duraciones en ns), para que sean verificables las tasas calculadas:

| Modelo | `total_duration` | `load_duration` | `prompt_eval_count` | `prompt_eval_duration` | `eval_count` | `eval_duration` |
|---|---:|---:|---:|---:|---:|---:|
| E2B | 17033245158 | 12547951180 | 49 | 488964763 | 96 | 3869252540 |
| E4B | 22785263082 | 14217229864 | 49 | 1012941536 | 96 | 7434790059 |
| 26B | 62759569873 | 53111957350 | 49 | 2532745324 | 96 | 7005718132 |

| Modelo | Pico VRAM (GiB) | Pico GTT (GiB) | RAM disponible inicio / mínimo (GiB) | Aumento máx. swap (MiB) | GPU ocupación pico | CPU / GPU °C máx. | Muestras |
|---|---:|---:|---|---:|---:|---|---:|
| E2B | 7,229 | 0,051 | 5,108 / 3,550 | 124,039 | 97% | 72,13 / 56 | 68 |
| E4B | 9,647 | 0,051 | 5,140 / 3,310 | 0 | 99% | 81,38 / 59 | 91 |
| 26B | 18,121 | 0,051 | 5,134 / 3,371 | 0 | 99% | 80,00 / 59 | 250 |

Los picos son muestras globales del host (incluido consumo de fondo), no memoria exclusiva del proceso. Después del E2B subió el uso de swap y al terminar quedaban 123 MiB en uso frente a 8 KiB iniciales; RAM disponible volvió a 5,1 GiB. Las temperaturas corresponden a ejecuciones cortas, insuficientes para diagnosticar límites térmicos sostenidos. El log de asignación de Ollama reportó 7,2 / 9,8 / 18,4 GiB de memoria total (incluye buffers CPU/GPU) y KV de 72 / 224 / 880 MiB respectivamente. En el 26B, 16,6 GiB de pesos en GPU, 667,5 MiB en CPU y 188,1 MiB de compute graph GPU.

Para repetir una petición individual con los parámetros exactos, usar este cuerpo (modificar únicamente el tag para los otros dos ensayos), comprobando antes `ollama ps` vacío y memoria disponible. El benchmark completo de fase 1 automatizará el muestreo, guardará los registros brutos y distinguirá frío/caliente. El comando siguiente expone la respuesta y los datos terminales del runtime; TTFT requiere medir el primer registro con contenido mediante reloj monotónico desde antes del envío.

```bash
curl --fail-with-body --no-buffer --max-time 120 \
  http://127.0.0.1:11434/api/generate \
  -H 'Content-Type: application/json' \
  --data '{"model":"gemma4:26b","prompt":"Explica en español, en tres párrafos breves, cómo funciona la memoria compartida de una GPU integrada y cómo afecta a la inferencia de modelos de lenguaje. Incluye un ejemplo concreto.","stream":true,"think":false,"keep_alive":0,"options":{"num_ctx":4096,"num_predict":96,"temperature":0,"seed":42}}'
```

La comparación con los ~10 tok/s históricos y con los resultados de terceros queda condicionada a la igualdad de parámetros, estados de caché y hardware. [Campos y unidades de la API Ollama](https://docs.ollama.com/api/generate).

### Disponibilidad de los candidatos recientes (consulta externa de 2026-12-21)

Los tamaños son los publicados de archivos o tags (GB decimales), no el consumo medido de RAM/VRAM durante inferencia. Todos los candidatos requieren seleccionar una versión concreta de runtime, cuantización, plantilla e identidad del artefacto. Ollama instalado 0.20.5 precede a los lanzamientos de noviembre/diciembre de 2026; para nuevos formatos el soporte en el registro actual no acredita compatibilidad con el binario local. Ninguno de los candidatos nuevos se descargó ni ejecutó.

| Modelo | Artefacto y requisitos verificados | Evaluación inicial para el A9 Max |
|---|---|---|
| Gemma 4 | Tags `gemma4:e2b`, `gemma4:e4b` y `gemma4:26b` disponibles y operativos; ver mediciones. [Biblioteca Ollama](https://ollama.com/library/gemma4) | Prioridad 0. Referencia Q4_K_M. |
| MiniCPM5 | OpenBMB `MiniCPM5-15B-A2.5B` MoE (15B totales, 2,5B activos). GGUF oficial Q4_K_M 9,12 GB, Q8_0 16 GB y BF16 30 GB. El proveedor indica llama.cpp b12847 o posterior y documenta Ollama; hay builds LCO específicas de llama.cpp-omni que requieren ese fork. También variantes 1B/2B. [Tarjeta del modelo](https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B), [GGUF oficial y requisitos](https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B-GGUF), [archivos](https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B-GGUF/tree/main) | Prioridad alta. Q4 estándar tiene margen según tamaño; comenzar con 4K de contexto y b12847+ fijado, verificar HIP/Vulkan y la versión mínima de Ollama si se usa. |
| Inkling 2 Mini | Thinking Machines Lab, MoE de ~26B con capas repetidas; checkpoint original ~20 GB, mezcla NVFP4/MXFP8. Su proveedor indica soporte de DGX Spark y Apple Silicon de ≥32 GB, recomienda ≥32 GB VRAM en otras plataformas. Tag `inkling-2-mini` de 19–20 GB; Unsloth publica GGUF UD-Q4_K_M de 16,6 GB para llama.cpp. [Modelo original](https://huggingface.co/thinkingmachines/Inkling-2-Mini), [GGUF](https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/tree/main), [tags Ollama](https://ollama.com/library/inkling-2-mini/tags) | Probar GGUF Q4 con contexto corto y soporte explícito de arquitectura looped en una revisión fijada. Original/subvariantes con formatos especializados requieren verificar kernels en AMD. Velocidad y huella reales desconocidas. |
| Muse Glimmer 1.5 | Meta, denso 30B multimodal publicado 18-12-2026. Oficial GGUF INT4 de texto 15,7 GB, proyector 1,7 GB, draft DFlash2 1,9 GB; BF16 59,6 GB. Tag `muse-glimmer-1.5:30b` ~19 GB, la documentación indica 24 GB GPU o 32 GB Mac para versión cuantizada. [Meta, artefactos](https://dev.meta.ai/docs/muse-glimmer/get-the-model), [GGUF](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF), [Ollama](https://ollama.com/library/muse-glimmer-1.5) | Candidato viable por tamaño de texto, con competencia por la memoria física; ensayar primero sin visión/draft. Compatibilidad con la iGPU y versión Ollama local pendiente; 24 GB de una GPU dedicada no equivalen a su UMA. |
| Qwen4 35B-A3B | Qwen publicó el modelo el 04-12-2026; ~35B principales, ~3,8B activos y ~20,5B adicionales PLE (aprox. 56B totales). GGUF compatible con versiones recientes de llama.cpp. `qwen4:35b-a3b-q4_K_M` 37 GB; BF16 114 GB. En Unsloth UD-Q4_K_M 35,2 GB, UD-Q2_K_XL 27,7 GB e IQ2_M 26,6 GB en dos partes. [Qwen](https://huggingface.co/Qwen/Qwen4-35B-A3B), [arquitectura HF](https://huggingface.co/blog/qwen4), [Ollama](https://ollama.com/library/qwen4/tags), [UD-Q2_K_XL](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main/UD-Q2_K_XL), [UD-IQ2_M](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main/UD-IQ2_M) | Q4 excede la memoria física y Q2 de ejemplo ya supera la VRAM dedicada sin KV/buffers. Posponer hasta verificar cuantización más pequeña o estrategia de embeddings/offload que conserve margen para SO y servicios. El menor número de parámetros activos no evita almacenar los pesos y puede existir coste de lectura de memoria. El Qwen3.6 local es otra arquitectura/versión. |

En la próxima fase comprobar revisión/sha256 de cada archivo y soporte del backend elegido, sin instalar modelos que no superen la estimación conservadora de memoria. No extrapolar cifras de calidad publicadas al contexto, hardware o cuantización local.

### Servicios, versiones y diferencias con Ansible

| Servicio | Estado real y contraste |
|---|---|
| Ollama | systemd active/enabled, PID 1353 en toda la auditoría. 11434 expuesto en todas las interfaces, drop-in efectivo para `OLLAMA_HOST`, roles solo copian unidad base sin representar este ajuste o grupos GPU explícitos. API `/api/version` 200. |
| OpenWebUI | Contenedor `open-webui` healthy, `ghcr.io/open-webui/open-webui:main`, política `unless-stopped`, **red host**, `OLLAMA_BASE_URL=http://127.0.0.1:11434`, 8080 en todas las interfaces, volumen **nombrado `open-webui`** montado en `/app/backend/data`. Rol declara red bridge con publicación 8080 y `host-gateway`, bind `openwebui_data/` (no coincide). Reconciliar una vez inventariado y protegido el volumen real. `/health` 200. La etiqueta de versión de la imagen es `main`; no se determinó versión semántica. |
| Qdrant | Contenedor activo `qdrant/qdrant` (tag implícito latest), v1.17.1 vía `GET /`, red bridge, `6333:6333` host IPv4/IPv6; 6334 declarado en contenedor sin publicación. Rol declara 6333/6334 publicados. Bind real `~/ai-stack/qdrant_storage:/qdrant/storage`, política `unless-stopped`. GET `/` y `/collections` 200 sin credenciales; no se registró el contenido de colecciones. |
| Backend | `ai-backend.service` active/enabled, PID 2166 durante auditoría; `/usr/bin/node ~/ai-stack/server.js`, working directory del repositorio, `NODE_ENV=production` sin `OLLAMA_MODEL` en entorno efectivo consultado. El template sí declara esa variable. 3000 en todas las interfaces, `/health` 200. |
| Node.js | `/usr/bin/node` v20.20.2 (servicio), distinto de v22.22.3 en PATH interactivo y versión 22.x prevista por Ansible. Express `^5.2.1` declarado. |
| Docker / Ansible | Docker 29.5.2; Ansible core 2.16.3, colecciones `community.docker` 3.7.0, `community.general` 8.3.0, `ansible.posix` 1.5.4. |

IDs de imágenes activos (locales, diferentes de un digest de manifiesto remoto):

- OpenWebUI `sha256:b8095f79a6a8ffad8f830bdacc9b5b0aef805689b31bca0b065cc2424d3cfaeb`.
- Qdrant `sha256:94728574965d17c6485dd361aa3c0818b325b9016dac5ea6afec7b4b2700865f`.

Los listeners de Ollama, backend, OpenWebUI y Qdrant son accesibles en el ámbito de las interfaces donde escuchan, sujeto a firewall/red. Solo se comprobaron endpoints locales; Qdrant permite listar colecciones sin credenciales desde loopback, y Ollama permite consultar tags y generar texto. Quedan por verificar el alcance externo, la autenticación de otras operaciones Qdrant y la configuración efectiva de usuarios de OpenWebUI. En el código del backend no hay autenticación. La configuración de red debe preservar el acceso de la LAN y los clientes legítimos acordados con el propietario.

### Backend · auditoría estática

Revisión de `server.js` y `package.json`, sin modificar el backend ni hacer peticiones al endpoint de inferencia del proxy. El `/health` funciona, pero solo informa de la vida del proceso.

| Prioridad | Hallazgo | Consecuencia |
|---|---|---|
| Alta | `chunk.split('\n')` sobre cada bloque de red; `JSON.parse` dentro de `catch` vacío; no se conserva registro parcial ni se hace flush final de decoder | Se pierden registros NDJSON, incluso la línea terminal; el cliente puede recibir texto incompleto o quedar esperando indefinidamente. |
| Alta | Escribe contenido directo como `data: ${json.response}`; uso de `\\n` literal en el cierre de métricas, error y `[DONE]` | El contenido multilínea y los delimitadores pueden romper el framing SSE; las métricas y la terminación no tienen formato de evento consistente. |
| Alta | `tokenCount++` al recibir un campo `response` y divide por latencia total (incluida carga/prefill) | Fragmentos de transporte no equivalen a tokens del modelo; tasa incorrecta y sin TTFT. Usar `eval_count`, `eval_duration`, campos de prefill/carga y medición monotónica del cliente. |
| Alta | Modelo `llama3` y URL hardcodeados, aunque Ansible intenta elegir `OLLAMA_MODEL=gemma4:e4b` | La carga de `/chat` difiere del perfil de referencia, de OpenWebUI y de la intención del playbook. |
| Alta | Sin comprobar `ollamaResponse.ok`, cuerpo nulo, errores NDJSON o EOF prematuro; headers SSE se establecen antes de comprobar upstream | Errores difíciles de recuperar, posible falta de cierre de respuesta o status incorrecto. |
| Alta | Sin `AbortController`, timeout ni manejadores de cierre del cliente; sin backpressure/gestión de `res.write()` | Trabajo y memoria retenidos con desconexiones o consumidores lentos. |
| Alta | Sin admisión, cola acotada o coordinación de requests/modelos en el gateway | Saturación y competencia por memoria/caché. `OLLAMA_NUM_PARALLEL=1` limita paralelismo de runner, no la carga admitida por el gateway o residentes de modelos distintos. |
| Media | `fullText` crece durante el stream sin uso; validación del prompt solo por truthiness; no hay límites de negocio ni API auth | Consumo innecesario, entradas inválidas y acceso dependiente de la protección de red. |
| Media | `npm test` termina con error placeholder; sin pruebas reales ni contrato SSE explícito | Es necesario fijar la compatibilidad de `/chat` con tests antes de cambiar el protocolo y migrar JavaScript a TypeScript. |

### Ansible · auditoría estática y validación

- `ansible-playbook --syntax-check` pasó en los perfiles remoto y local, con las colecciones instaladas. `ansible-inventory -i inventory.local.yml --graph` mostró grupo `ai_lab` con `localhost`. No se evaluó convergencia/idempotencia real, ni se contactó el inventario remoto.
- `roles/docker/tasks/main.yml` usa `latest` y `main` flotantes, las colecciones tienen mínimos abiertos, y el instalador Ollama procede de URL sin pin de versión/checksum. `docker_pull_images` está declarado pero no se utiliza en las tareas. Configuración de red/volúmenes divergente. Un `docker_container` puede recrear el contenedor si se reconcilian esas diferencias.
- `roles/docker/defaults/main.yml` contiene un valor literal no vacío para la clave de OpenWebUI, versionado. Su validez/uso real no se verificó; se omitió el valor. La tarea pasa `WEBUI_SECRET_KEY` sin `no_log`; migrar valores de despliegue a secretos protegidos y evaluar rotación de sesiones.
- `roles/backend/tasks/main.yml` ejecuta `npm ci --omit=dev` sin condición de cambios, siempre notifica restart, y en modo remoto sigue `main`. El repo activo es el working directory del servicio. En modo local se omite checkout y se reutiliza el árbol local, pero no se detectan cambios realistas de dependencias ni se aísla el despliegue. Los handlers se declaran con restart antes de daemon-reload, por lo que corresponde ordenar su ejecución.
- `roles/ollama/tasks/main.yml` copia la unidad y notifica solo daemon-reload; el cambio de unidad por sí mismo no notifica restart. `ollama_warmup_enabled=false` no deshabilita una unidad ya habilitada. Pulls opcionales ignoran fallos (`failed_when: false`) y marcan `changed_when: false`. Warmup hardcodeado E4B, `sleep 5` y curl sin `--fail`/timeout; comprueba completar proceso, no respuesta válida. El rol no representa los ajustes GPU actualmente efectivos.
- En `roles/base`, hay dos refrescos de apt (el segundo incondicional), URL de repositorios y Node sin versiones reproducibles, y se establece `0755` en el home del usuario. Revisar identidad de servicio y modo de archivos, conservar los accesos legítimos. `ansible/roles/ssh` sobreescribe todo `.ssh/config` y desactiva host key checking en plantilla y configs de Ansible; gestionar solo la entrada propia y verificar huellas del host.
- `.gitignore` ignora `qdrant_storage/` y `open-webui/`, pero no `openwebui_data/` propuesta por el rol. Evitar seguimiento accidental de datos y secretos. `health.sh` trunca respuestas y no valida todos los códigos de salida; `logs.sh` muestra logs completos recientes, revisar antes de compartir. Ambos pueden mejorar con checks por endpoint y filtrado de campos sensibles.

### Reproducción de las consultas y estado al cerrar la sesión

Consultas útiles (desde el host, sin elevar permisos):

```bash
git status --short --branch
git log -1 --oneline
cat /etc/os-release
uname -srmo
lscpu
free -h
swapon --show
df -hT /
lsblk -e7 -o NAME,SIZE,TYPE,FSTYPE,ROTA,MODEL
lspci -nnk
id ollama
ls -l /dev/kfd /dev/dri
cat /sys/class/drm/card0/device/mem_info_{vram,gtt}_{total,used}
sensors
ollama --version
ollama list
ollama ps
systemctl show ollama ai-backend docker ollama-warmup -p Id -p ActiveState -p SubState -p MainPID -p UnitFileState -p FragmentPath -p DropInPaths
docker ps --format '{{.Names}} {{.Image}} {{.Status}} {{.Ports}}'
docker inspect --format '{{.Name}} {{.HostConfig.NetworkMode}} {{range .Mounts}}{{.Type}}:{{.Source}} -> {{.Destination}}; {{end}}' open-webui qdrant
ss -lnt
curl -fsS http://127.0.0.1:11434/api/version
curl -fsS http://127.0.0.1:11434/api/tags
curl -fsS http://127.0.0.1:11434/api/ps
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:6333/
curl -fsS http://127.0.0.1:8080/health
```

Para evidencias de GPU, consultar el journal de Ollama por patrones específicos `inference compute`, `offloaded [0-9]+/[0-9]+ layers`, `model weights`, `kv cache`, evitando volcar el entorno o conversaciones. Para Ansible, desde `ansible/`:

```bash
ANSIBLE_BECOME_ASK_PASS=False ansible-playbook -i inventory.ini playbook.yml --syntax-check
ANSIBLE_CONFIG=ansible.local.cfg ANSIBLE_BECOME_ASK_PASS=False ansible-playbook playbook.yml --syntax-check
ANSIBLE_CONFIG=ansible.local.cfg ansible-inventory -i inventory.local.yml --graph
```

Al cerrar, Ollama, backend y Docker seguían activos; PIDs de Ollama y backend iguales a los iniciales. OpenWebUI healthy y Qdrant activo, mismos contenedores, los cuatro checks HTTP daban 200, y `/api/ps` volvió a estar vacío. Los pilotos no cambiaron configuración de Ollama; el uso de swap residual descrito fue un efecto temporal de cargar modelos, sin borrar cachés del sistema. El repositorio de servicio conserva el código original de `main` en esta rama documental.

### Pendientes para la siguiente sesión

- Instrumentar y ejecutar la fase 1 con runs de carga fría/caliente, varias repeticiones, prompts de distinta longitud, resultados brutos y calidad. Medir ancho de banda o frecuencias cuando haya herramienta adecuada y efectos térmicos sostenidos antes de atribuir un cuello de botella a memoria o temperatura.
- Preparar llama.cpp en entorno aislado con revisiones fijadas, validar acceso GPU del usuario y SDK dependiente de hardware. Solicitar aprobación si se necesitan paquetes, cambios de grupos o configuración privilegiada. Comparar Ollama/llama.cpp ROCm y Vulkan con igualdad de condiciones.
- Verificar compatibilidad exacta de cada candidato con revisiones backend GPU y artefactos disponibles, cuantización y presupuesto de memoria antes de realizar downloads. No se han determinado aún las versiones mínimas de Ollama para los nuevos modelos, ni se han realizado inferencias con ellos.
- Reproducir la auditoría estática del backend con upstream simulado y resolver sus problemas de streaming y métricas en rama aislada. Revisar drift Ansible, protección de secretos y puertos antes de planificar un despliegue.

## 2026-12-22 (UTC) · Fase 5.1

Rama `feat/gateway-typescript` sobre `3706f2c`. Migración a TypeScript estricto, NodeNext y compilación en `dist/`. Arquitectura de routers, controladores, servicios, proveedores y errores documentada en AGENTS.md. Ansible compila cuando cambia la huella de fuentes o dependencias y systemd ejecuta el JavaScript compilado.

Validación aislada con Node 26.15.1: `npm run typecheck` y `npm test` (29/29). Ambos perfiles Ansible superan `--syntax-check`. Pendientes convergencia en VM, smoke test real y despliegue autorizado.

## 2026-12-22 (UTC) · Fase 5.2

Rama `feat/openai-chat-api` sobre `99124b7` (migración 5.1). API compatible de texto con inventario, historial multivuelta, opciones de sampling, límites de generación, SSE, respuestas completas, errores y usage nativo. Cola y admisión únicas para ambas APIs. Ver [openai-api.md](openai-api.md).

- Node 26.15.1, SDK JavaScript 7.80.0 y SDK Python 3.75.0. `npm run typecheck`; `OPENAI_TEST_PYTHON=/tmp/ai-lab-openai-sdk/bin/python npm test`: 39/39, incluidos SDK, autenticación, concurrencia, cancelación y errores. Proveedor simulado para las pruebas automatizadas.
- Smoke real aislado en puerto loopback efímero, con `gemma4:e2b` (digest abreviado 7fbdbf8f5e45), contexto 4096, temperatura 0, 32 tokens máximos, keep_alive=0. Inventario anterior sin modelos residentes, 7,4 GiB RAM general, 4,0 GiB disponible, 24 GiB VRAM total, 204247040 bytes usados. Una petición a /v1/chat/completions devolvió HTTP 200, finish_reason=length, prompt_tokens=22, completion_tokens=32, total_tokens=54. Ollama descargó el modelo tras terminar; Ollama, backend y Docker seguían activos. RAM disponible posterior 4,7 GiB; swap pasó de 542 MiB a 1,4 GiB. Por ello no se ejecutó otra inferencia en esta sesión. No es un benchmark de rendimiento.
- npm audit --omit=dev informó tres vulnerabilidades preexistentes en dependencias transitivas (body-parser, proxy-addr y qs). Pendiente revisar actualización de dependencias antes de desplegar.
- Pendientes revisión de rama, PR, convergencia de Ansible en VM y despliegue autorizado. No se modificaron los servicios activos.

## 2026-12-22 (UTC) · Fase 5.3

Rama `feat/model-routing` sobre `5760e6c`. Catálogo declarativo de los tres Gemma Q4_K_M con digest completo, cuantización, versión Ollama 0.20.5, capacidades inventariadas, contexto 4096 y medidas de la campaña repetida. Perfiles fast, balanced, quality y auto expuestos en /v1/models y aplicados a ambos endpoints de generación dentro de la cola única. Fallback autorizado solo en admisión; modelos explícitos conservan identidad. Configuración alternativa mediante MODEL_CATALOG_JSON o backend_model_catalog en Ansible. Ver [model-routing.md](model-routing.md).

- Node 26.15.1: `npm run typecheck` y `OPENAI_TEST_PYTHON=/tmp/ai-lab-openai-sdk/bin/python npm test`, 49/49, incluido registro de una familia nueva, digest/versión incompatibles, memoria, residencia, allowlist, contexto, capacidad y ausencia de fallback tras despacho.
- Sintaxis Ansible local y remota correcta. Convergencia en VM y PR pendientes.
- Inventario real confirmó los tres digests, tamaños y cuantización esperados. Antes de la prueba, 7,4 GiB RAM general, 4,3 GiB disponibles, 24 GiB VRAM total, 204259328 bytes usados y sin residentes. Smoke aislado de `fast` con temperatura 0, contexto 4096, max_completion_tokens=16, keep_alive=0. HTTP 200, seleccionado gemma4:e2b, finish_reason=length, prompt_tokens=22, completion_tokens=16, total_tokens=38. RAM disponible inicial 4643348480 bytes y mínima 3022159872; swap inicial 1356816384 bytes, pico 1512148992. Sin superar límites de aborto (1 GiB RAM disponible o +256 MiB swap). Tras terminar, Ollama sin residentes, 4,5 GiB RAM disponible, servicios activos. La versión real 0.20.5 y el inventario final con el filtro de versión se comprobaron por separado sin cargar otro modelo.
- Sin cambios privilegiados ni despliegue. Conservada la política de compatibilidad para tags instalados sin catálogo, solo accesibles explícitamente. La estimación contextual por bytes UTF-8 y la reserva de memoria son conservadoras; pendiente tokenización exacta específica de cada modelo y evaluación de calidad ampliada.

## 2026-12-22 (UTC) · Fase 5.4

Rama `feat/llama-provider` sobre `54ad8c8`. Interfaz común de proveedores, normalización SSE/NDJSON, gestor Node aislado autenticado, proceso llama-server con clave privada de ejecución y verificación de revisión, dispositivo y SHA-256. Coordinador único, selección explícita de llama.cpp y aliases exclusivamente Ollama. Servicio systemd opcional separado, acceso GPU limitado a su identidad, deshabilitado por defecto. Ver [llama-provider.md](llama-provider.md).

- Node 26.15.1, `npm run typecheck`, `OPENAI_TEST_PYTHON=/tmp/ai-lab-openai-sdk/bin/python npm test`: 56/56 (incluida secuencia de proveedores con simulación, métricas native timings, verificación de artefacto, protección de operación, exclusión de residentes y cancelación). Sintaxis Ansible local y remota correcta.
- Consulta real confirmó Ollama sin residentes, 24 GiB VRAM, ~7,4 GiB RAM general y acceso GPU del usuario de ensayo existente. Vulkan0 enumeró Radeon 890M; build 13548, commit 18e1bd7e5. Artefacto E2B nativo de texto SHA-256 dd5b0c84716c320785457ce17cb3368026c2538b3b28db290b88a1c72176e2e2, 6178839072 bytes. Primer intento de smoke tuvo un error del script en la URL de consulta del estado (doble barra); se verificó ausencia de procesos llama-server y residentes Ollama antes de repetir.
- Segundo intento, tras confirmar enfriamiento, gestión y gateway en puertos loopback efímeros y runner 18081, contexto 4096, temperatura 0, límite 16 tokens, mismo mensaje de prueba para ambos proveedores. llama.cpp devolvió HTTP 200, modelo gemma4:e2b-llama-vulkan, prompt_tokens=30, completion_tokens=9, total_tokens=39, finish_reason=stop. El estado del gestor estaba vacío antes de seleccionar Ollama. La solicitud Ollama se canceló por guarda de memoria (swap +302706688 bytes superior al límite 256 MiB). MemAvailable inicial 5272326144 bytes, mínimo 4127977472; swap inicial 1736044544, pico 2038751232. Después de la cancelación, se comprobó descarga de Ollama, sin proceso llama-server, 5,1 GiB RAM disponible y ~1,9 GiB swap usado. Ollama, backend y Docker seguían activos. No se repitieron cargas por presión de memoria.
- Pendiente completar el criterio de inferencias reales consecutivas con margen de memoria estable, convergencia de la unidad en VM y PR/despliegue autorizado. El resultado actual verifica ejecución real Vulkan y liberación, y coordinación de ambos runtimes con upstream simulado. No se modificaron servicios activos.

## 2026-12-22 (UTC) · Fase 5.5

Rama `feat/gateway-capabilities` sobre `708fbfc`. Visión por data URLs base64 (PNG/JPEG/WebP), validación de formato, dimensiones, tamaño y cantidad; presupuesto contextual y reserva adicionales. Tool calling con llamadas nativas, IDs, argumentos validados y resultados históricos; el cliente conserva la ejecución de funciones. JSON Schema local validado con Ajv y patrones mediante RE2; el contenido estructurado se publica tras la validación. Razonamiento separado de la respuesta visible y exposición explícita mediante think. Enrutamiento condicionado por capacidades registradas; llama.cpp derivado sigue habilitado para texto.

- Node 26.15.1, `npm run typecheck` y `OPENAI_TEST_PYTHON=/tmp/ai-lab-openai-sdk/bin/python npm test`: 72/72. Pruebas de imágenes válidas y límites, capacidad/routing, herramientas e historial, SDK oficial, JSON válido/inválido, patrones RE2, razonamiento en ambos modos y rechazo de capacidades incompatibles. Dependencias Ajv 8.20.0, image-size 2.4.0 y re2-wasm 1.0.2. La auditoría npm sigue informando las tres vulnerabilidades transitivas preexistentes documentadas en 5.2.
- Consulta /api/show de los tres Gemma: completion, vision, tools y thinking (audio adicional E2B/E4B). Ollama 0.20.5, 24 GiB VRAM, ~7,4 GiB RAM general y sin residentes. Todas las inferencias de esta sesión utilizaron gemma4:e2b, digest 7fbdbf8f5e45..., contexto 4096, temperatura 0, imagen sintética PNG roja 64×64, puertos loopback efímeros y vigilancia de memoria.
- Primera petición visión+JSON Schema con think=false y límite 64 tokens: HTTP 502 por JSON visible inválido, correctamente rechazado. MemAvailable inicial 5276618752 bytes, mínima 3569164288; swap inicial 1980616704, pico 2020003840. Runner descargado.
- Reintento por capacidades sobre el mismo runner E2B: visión con think=false, límite 128, HTTP 200, respuesta Red, 282 tokens de entrada y 2 de salida. JSON Schema de texto con think=false, límite 128, volvió a recibir HTTP 502 por contenido visible inválido. Función get_color con think=true, límite 256, HTTP 200, finish_reason=tool_calls, canal de razonamiento presente, 75 tokens de entrada y 238 de salida. No se ejecutó la función. RAM inicial 5318344704 bytes, mínima 3423354880, swap inicial/pico 2017177600 bytes. Runner liberado.
- Se contrastó la incompatibilidad de JSON estructurado con think=false con [incidencia upstream #15260](https://github.com/ollama/ollama/issues/15260). Se incorporó structuredRequiresThinking al catálogo de la revisión fijada. Se rechazan solicitudes explícitas incompatibles antes de generar; el comportamiento convencional de JSON activa pensamiento nativo con canal oculto.
- Tras enfriamiento DIMM a 44,25 °C y comprobación de Ollama vacío, prueba JSON Schema sin think explícito, límite 384, keep_alive=0. HTTP 200, resultado validado {"color":"red"}, 65 tokens de entrada, 7 de salida, reasoning_content ausente. RAM inicial 5223817216 bytes, mínima 3370311680; swap inicial/pico 2013487104 bytes, sin incremento; DIMM máxima 47,75 °C. Al cierre sin residentes ni procesos llama-server; servicios Ollama, backend y Docker activos. No se aplicaron cambios al servicio activo.
- Criterio funcional de 5.5 verificado con pruebas por capacidad y rechazo correcto. Las combinaciones adicionales de capacidades y mediciones de contexto/memoria multimodal se evalúan posteriormente. Ver [gateway-capabilities.md](gateway-capabilities.md).

## 2026-12-23 (UTC) · Fase 5.6

Rama `feat/rag-index`, acumulada sobre `0471dd1`. El worktree temporal desapareció tras la interrupción de la sesión anterior; se reconstruyó el código en `~/ai-lab-experiments/rag-index` y se confirmaron commits intermedios `69340fb` y `4ca9a6e`. Se repitió la campaña para conservar los resultados brutos en Git. Los modelos descargados durante la sesión anterior permanecían instalados.

- EmbeddingGemma 300M BF16, manifest 85462619ee721b466c5927d109d4cb765861907d5417b9109caebc4e614679f1, 621875917 bytes, 768 dimensiones, arquitectura gemma3, licencia Gemma Terms of Use. Qwen3 Embedding 0.6B Q8_0, ac6da0dfba84a81fdbfbaf330198c33cd77c4cdfc53e8bc50eb581914a15621d, 639150858 bytes, 1024 dimensiones, Apache-2.0. Ambos GGUF, artefactos verificados por Ollama, /api/show confirma capability embedding. EmbeddingGemma requiere Ollama >=0.11.10; Qwen validado experimentalmente en 0.20.5. EmbeddingGemma 2 pendiente de revisión de runtime compatible, sin descarga.
- Contexto configurado 2048, 12 documentos y 12 consultas sintéticas español/inglés/código, lotes 4, prefijos de ficha oficial. `node benchmarks/embeddingEvaluate.mjs benchmarks/baselines/2026-12-23-embeddings` (Node 26.15.1). EmbeddingGemma Recall@1 1, Recall@5 1, mediana caliente 157,434 ms; RAM inicial 5364879360 bytes y mínima 3887210496, pico VRAM 1138036736, swap +90112. Qwen Recall@1 11/12, Recall@5 1, mediana 170,126 ms; RAM inicial 5263466496 y mínima 4126007296, pico VRAM 1442717696, swap sin crecimiento. Ollama reportó 100% GPU en ambos (size_vram=size). Se conservan las reservas más altas de las dos sesiones. EmbeddingGemma seleccionado como default inicial.
- Endpoint /v1/embeddings, cola compartida, comprobación de liberación, CLI con raíces autorizadas, metadatos de página/sección/líneas, hashes, UUID determinista, lotes reanudables y colecciones versionadas. Ver [rag-index.md](rag-index.md). Node 26.15.1, SDK JS y Python 3.75.0: 82/82 pruebas, tipo estricto correcto. Python SDK restaurado en `~/ai-lab-experiments/openai-sdk-venv`.
- Smoke real con Qdrant 1.17.1 (imagen digest fijado), contenedor desechable en 127.0.0.1:16333 con tmpfs independiente y gateway en puerto loopback efímero. Cuatro documentos sintéticos Markdown/TXT/TS/PDF de dos páginas, un fichero de secretos excluido, seis puntos. Primera indexación insertó seis; repetición reutilizó seis sin nuevas llamadas de embedding, mismo hash de revisión 7a677cf7decfe294bc96f83f2327d90eb332203d0074bd761488b9b5fae1a6ac. Cambio de documento creó revisión 9404e0ff8bc78cfb6015031132ce81f1153dc3838e6e190a02108e7d8e9c1284, seis puntos, alias actualizado y primera colección conservada. Verificación final con vectores recuperados, RAM inicial 5135822848, mínima 3737989120, swap inicial 9482240/pico 10141696, temperatura DIMM máxima 43 °C. Ollama quedó vacío y el contenedor desechable se detuvo. Script reproducible `benchmarks/indexSmoke.mjs`.
- Hallazgo operativo previo al trabajo: el backend de producción release 4.4-6cdcdc7 está en auto-restart con EADDRNOTAVAIL al intentar escuchar en 192.168.1.42:3000. No se alteró su configuración ni se desplegó la rama. Ollama, Docker, Qdrant y OpenWebUI siguen activos. La política de red del despliegue requiere revisión autorizada antes de volver a activar el listener LAN.
- Sintaxis Ansible local y remota correcta (`ansible-playbook --syntax-check` con los respectivos inventarios). Convergencia en VM y PR pendientes.


## 2026-12-23 (UTC) · Fase 5.7

Rama `feat/rag-chat` sobre `a1847aa`. Alias RAG por perfil, recuperación de revisión publicada y fijada, verificación de metadatos y hashes, ajuste de contexto y referencias verificadas antes de entregar texto por JSON/SSE. Una reserva cubre embedding, recuperación, generación y descarga. Activación explícita de biblioteca compartida en Ansible. Ver [rag-chat.md](rag-chat.md).

- Estado inicial: 7,4 GiB RAM general, 24 GiB VRAM, ~5 GiB RAM disponible y Ollama vacío. Node 26.15.1, `npm run typecheck`, `OPENAI_TEST_PYTHON=~/ai-lab-experiments/openai-sdk-venv/bin/python npm test`: 87/87. Sintaxis Ansible local y remota correcta.
- Qdrant 1.17.1 aislado en 127.0.0.1:16333, imagen digest 94728574965d17c6485dd361aa3c0818b325b9016dac5ea6afec7b4b2700865f, tmpfs independiente. EmbeddingGemma 300M (contexto 2048), Gemma4 E2B (contexto 4096, temperatura 0, semilla 42, think=false, salida 192 tokens). Corpus de 12 documentos y 12 consultas, tres preguntas de generación y dos fuera del corpus. Umbral 0,50: Recall@5 7/12, Fibonacci correctamente citado, dos abstenciones correctas y dos falsas abstenciones. RAM mínima 3614330880, swap +131063808, DIMM máximo 45,5 °C.
- Umbral calibrado 0,35: Recall@5 12/12. Respuesta española sobre autenticación correctamente citada. La guarda de swap abortó la segunda generación (+276815872 bytes), RAM mínima 3720163328, DIMM 46,5 °C. Ollama quedó vacío tras la cancelación, comprobado antes de reintentar. Tercera campaña: respuesta inglesa sobre ACID correctamente citada, dos abstenciones correctas, Recall@5 12/12. RAM inicial 5559861248, mínima 3836616704, swap inicial 417902592/pico 450514944, DIMM 46,25 °C. El fragmento de Fibonacci recuperado fue idéntico con ambos umbrales. Precisión de citas 3/3 en las tres respuestas pertinentes, abstención 2/2 con umbral calibrado. Datos en `benchmarks/baselines/2026-12-23-rag/` y script `benchmarks/ragEvaluate.mjs`. Corpus sintético pequeño; ampliar evaluación en uso real.
- Ollama vacío y Qdrant de prueba detenido al cierre. Servicios de producción sin modificaciones. Pendientes revisión, convergencia VM y despliegue autorizado en 5.8.


## 2026-12-23 (UTC) · Fase 5.8

Rama `feat/gateway-release` sobre `314d81a`. Eventos JSON correlacionados con `X-Request-Id`, tiempos de cola/admisión/recuperación separados, métricas generativas y muestras de RAM/VRAM/RSS, estado de errores SSE, cancelación, alternativas de routing, métricas de embeddings y recuperación. Instalación idempotente de la CA pública en OpenWebUI, renovación de hoja bajo la CA existente y procedimiento de actualización/rollback posterior a 4.4. Ver [gateway-release.md](gateway-release.md) y [GATEWAY-RELEASE.md](../ansible/GATEWAY-RELEASE.md).

- Node 26.15.1, typecheck y 88/88 pruebas HTTP/unitarias con SDK JS/Python. 13/13 pruebas de mantenimiento, sintaxis Ansible local, remota y rehearsal correctas. Renovación de certificado ensayada con CA sintética y rechazo de hoja/IP incompatible.
- VM aislado `ai-lab-44-vm` (3 GiB, 2 vCPU), sin GPU ni datos de producción. Transferencia del código y 86 objetos de caché npm de las dependencias fijadas. Primera convergencia backend detectó que faltaba la unidad firewall del estado revertido anterior; se incluyó el rol de red y convergió. Segundo pase incremental 0 cambios. Primera ejecución completa detectó Qdrant sintético en el puerto anterior; backup nuevo `rehearsal-5.8` verificado (SHA y SQLite quick_check), migración del bind preservando contenedor original detenido, y segunda ejecución completa `ok=103 changed=0 failed=0`. Último pase de red/backend con validación de CA recuperable `ok=49 changed=0 failed=0`. OpenWebUI real de imagen fijada: administrador sintético verificó conexión HTTPS, inventario, JSON y SSE usando gateway systemd y upstream sintético; restaurada configuración previa. Cliente host en LAN VM verificó TLS/Bearer y bloqueo 11434/6333. VM detenido.
- Benchmark GEEKOM, Ollama 0.20.5, E2B digest 7fbdbf8f5e45..., 4096 contexto, temperatura 0, semilla 42, think=false, 128 tokens de salida, mismo prompt del baseline 21 dic; API Chat Completions (baseline Generate). HTTP 200 en frío y caliente, TTFT 4,130/0,199 s; generación 23,321/24,692 tokens/s, 148 tokens de entrada y 128 de salida. 7716247936 bytes, 100 % GPU. RAM inicial 5760020480, mínima 3815735296, swap 573022208→691740672, DIMM 45,75 °C. Sin residentes.
- Cierre 5.4: secuencia real llama.cpp Vulkan b13548 E2B derivado y Ollama, ambas HTTP 200 y contenido visible con `think=false`, mismo prompt y 16 tokens de límite, temperatura 0 y semilla 42. Vulkan 28/8 tokens, Ollama 14/2; finish_reason=stop. RAM inicial 6050541568, mínima 4497510400; swap 907374592→1002864640, DIMM 45,25 °C. Sin residente ni proceso llama-server. Evidencia en `benchmarks/baselines/2026-12-23-gateway/`.
- Propietario autorizó la ventana de mantenimiento y eligió instalar la CA en OpenWebUI para añadir la conexión desde la UI administrativa. Preflight de solo lectura: 192.168.1.39/24, más de 600 GiB libres, Qdrant loopback con bind original y contenedor pre-rebind detenido, Ollama vacío. El release previo sigue en auto-restart por dirección 192.168.1.42 ausente. Se preparó hoja válida para 192.168.1.39 en bundle privado, sin cambiar CA/token ni archivos de producción. `sudo -n true` requiere contraseña interactiva; ejecución privilegiada pendiente del propietario en su terminal SSH. Se prepara release detached separado y script `deployGatewayRelease.py` que realiza preflight, backup verificado, instalación de hoja, convergencias, verificación y rollback de unidad si falla. Prueba real de GPU acotada al final. No se modificaron servicios de producción durante validación.


### Despliegue de producción · 2026-12-23 UTC

- El propietario ejecutó la ventana autorizada con sudo interactivo. Release detached `~/ai-lab-experiments/releases/5.8-29e2ff7`, commit `29e2ff7e45165cc62c83a9e5b0c41f8b61212048`. Backup `/var/backups/ai-lab/gateway-5.8-29e2ff7` verificado por SHA-256 y SQLite quick_check. Renovación de hoja para 192.168.1.39 bajo la misma CA, token preservado. Convergencia 1: ok=58 changed=12 failed=0; segunda: ok=49 changed=0 failed=0. HTTPS, Bearer negativo/positivo e inventario verificados. OpenWebUI recibió la CA y reinició una sola vez.
- Primer smoke real de producción cancelado por guarda de memoria o temperatura. Journal: modelo gemma4:e2b, HTTP 499, min RAM muestreada 4013092864 bytes, sin residente al comprobar posteriormente; el script no especificó cuál umbral activó el aborto. El servicio permaneció sano y se confirmó release activo por BindReadOnlyPaths. Se repitió únicamente el smoke, sin repetir backup/despliegue, con los mismos límites: HTTP 200, 14 tokens de entrada, 2 de salida, finish_reason=stop, TTFT 3,545 s, 100 % GPU y contexto 4096. RAM inicial 5721464832 bytes, mínima 4118978560 (journal 4106506240), swap inicial 543920128/pico 578007040, DIMM máximo 44,25 °C. Telemetría de éxito y cancelación correlacionada comprobada.
- ai-backend, Ollama y Docker activos. Backend HTTPS 192.168.1.39:3000, OpenWebUI IPv4 8080, Ollama 127.0.0.1:11434 y Qdrant 127.0.0.1:6333; bind Qdrant original y contenedor pre-rebind detenido comprobados. Desde el contenedor OpenWebUI, Python con verificación TLS obtuvo HTTP 200 del gateway. Se mantiene la copia y el release anterior para recuperación. Pendiente del propietario añadir la conexión OpenAI-compatible en la administración de OpenWebUI, según su elección, y comprobación desde un cliente físico distinto de la LAN. Los alias RAG y gestor llama.cpp siguen opt-in hasta aprovisionar biblioteca y credenciales.

## 2026-12-23 UTC · 5.9 · Consolidación en desarrollo

Rama `feat/maintenance-5.9` desde `a64092b`. [README](../README.md) y [desarrollo](development.md) como entrada. Suites por comportamiento, fixture común y workflow CI. Reserva única de inferencia, cancelación HTTP compartida, adaptador de respuesta OpenAI y servicio de completions. Catálogo con alias reservados. Índice v2 con identidad del espacio vectorial y validación de referencias. Monitor de memoria compartido y tres casos adicionales de evaluación.

Activación con detección del release anterior, manifiesto de backup, verificación independiente y marca de compilación vigente. Se comprobó en lectura la ruta de 5.8 en la unidad instalada. El ensayo local extrajo las tareas desde Check compiled release stamp hasta Record successful backend build en un play temporal, sustituyendo el build por una copia de la versión y el handler por debug. Con huellas A, B, A, A se verificó el contenido del entrypoint y changed=2,3,3,0.

Validación local con Node 26.15.1, instalación limpia offline, SDK Python 3.75.0, `npm run typecheck`, `npm test`, arranque en 127.0.0.1 puerto 3100 y GET /health 200. Python 3.12 con unittest discover de mantenimiento. Syntax check de los tres inventarios Ansible y node --check de los benchmarks modificados. Comandos de regresión en [CI](../.github/workflows/validate.yml).

Pendientes antes del release el ensayo integral de convergencia y recuperación en VM, CI alojada y comparación GPU con 5.8 bajo idénticas condiciones, incluidos los ocho casos RAG a umbral fijo. Producción sin cambios. Revisar [migración v2](rag-index.md) si hay biblioteca activa y seguir [el procedimiento de actualización](../ansible/GATEWAY-RELEASE.md) durante una ventana autorizada.

### 2026-12-23 UTC · Cierre de la migración RAG v2

Comprobación de producción en lectura. El servicio ai-backend está activo en 5.8-29e2ff7 sin RAG_COLLECTION_ALIAS. Qdrant en 127.0.0.1:6333 devolvió cero alias en GET /aliases y cero colecciones en GET /collections. No hay índices v1 que migrar. La primera biblioteca autorizada se creará directamente en v2 con el indexador y el lector de 5.9. No se modificaron datos ni servicios.

## 2026-12-23 UTC · Candidato 5.9 preparado, pendiente de activación

Rama publicada feat/maintenance-5.9, release detached ~/ai-lab-experiments/releases/5.9-54c67e9, commit 54c67e9c735bb80b5f2a44b5f4bad1245fd37810. Instalación limpia offline y 96 pruebas Node correctas. [CI alojada](https://github.com/jfontdev/ai-lab/actions/runs/51336614568) correcta, incluidos mantenimiento y tres perfiles Ansible.

Resultados locales en ~/ai-lab-experiments/results/5.9-QXk7Uf. RAM general 7,4 GiB, VRAM 24 GiB. Ollama sin residentes antes y después. Los primeros intentos de gateway y RAG se detuvieron por incremento de swap superior a 256 MiB. Se conservaron los resultados y se repitieron con los mismos límites.

- node benchmarks/gatewayEvaluate.mjs con destino retry.json. Ollama 0.20.5, gemma4:e2b Q4_K_M, seed 42, temperatura 0, think false. TTFT frío/caliente 3,735/0,206 s, generación 24,20/24,70 tokens/s frente a 4,130/0,199 s y 23,32/24,69 en benchmarks/baselines/2026-12-23-gateway/evaluation.json. Una pareja de muestras por versión, insuficiente para inferir mejoras.
- RAG_TEST_QDRANT_URL=http://127.0.0.1:16333 RAG_SCORE_THRESHOLD=0.35 node benchmarks/ragEvaluate.mjs con destino rag2.json. Qdrant temporal con almacenamiento independiente, retirado tras la prueba. 12 fragmentos v2, 8 respuestas HTTP 200 y 7 referencias o abstenciones esperadas. En el caso 7 el modelo reconoció que faltaba el número de vectores pero citó d1 en vez de abstenerse con la fórmula prevista. Mantener RAG deshabilitado.
- VM ai-lab-44-vm sin GPU. Roles network,backend del inventario rehearsal con CA en OpenWebUI, ok=58 changed=8 y ok=50 changed=0, sin fallos. El upstream simulado en 18114 devolvió admisión 503 con menos de 2 GiB disponibles. Solo en la VM se ajustó temporalmente el mínimo a 1 GiB para el modelo ficticio. OpenWebUI pasó TLS, autenticación, modelos, JSON y SSE en 5.9 y tras rollback_unit a la unidad 5.8 guardada. VM apagada. No se ejecutó el wrapper privilegiado completo en la VM, que tiene rutas y datos distintos.
- Producción 5.8 sana por HTTPS en 192.168.1.39. Certificado verificado, Qdrant y OpenWebUI activos y qdrant-pre-rebind detenido. Pendiente ventana con sudo para backup verificado y activación según ansible/GATEWAY-RELEASE.md. Conservar 5.8 y su unidad para recuperación.

### 2026-12-23 13:13:12 UTC · 5.9 activa en producción

Confirmado por systemd el bind de 5.9-54c67e9 con NRestarts=0. HTTPS /health 200, /v1/models 401 sin credencial y 200 autenticado en journal. OpenWebUI healthy, Qdrant ready, qdrant-pre-rebind detenido y Ollama sin residentes. La petición gemma4:e2b tras activar el servicio terminó en HTTP 499 (cancelled=true, timeout=false, mínimo de RAM observado 4033630208 bytes). El journal no identifica la causa de la cancelación. Pendiente repetir solo la verificación con --verify-only. El manifiesto de backup requiere acceso privilegiado para una comprobación independiente.

Segundo intento con --verify-only. HTTPS, Bearer e inventario correctos. La guarda canceló la inferencia al crecer la swap global 302444544 bytes (288,43 MiB, máximo 256 MiB), con RAM disponible 4336218112 bytes y DIMM 44,5 °C. Journal HTTP 499 sin timeout. Después, backend activo con cero reinicios, Ollama sin residentes y vmstat sin escrituras a swap en tres intervalos de un segundo. La verificación GPU en producción queda pendiente. Se mantienen los límites originales.

### 2026-12-23 UTC · Cierre de 5.9

El último --verify-only confirmó HTTPS, Bearer, inventario y residencia completa de gemma4:e2b en GPU con las protecciones originales. El journal registró POST /v1/chat/completions HTTP 200, finalización stop, 14 tokens de entrada y 2 de salida, carga de 3,145 s, primer token a los 3,298 s y respuesta en 3,348 s. Mínimo de RAM disponible muestreado de 4286767104 bytes. Systemd mantiene 54c67e9 activo con cero reinicios. Se conserva 5.8 para recuperación. RAG sigue deshabilitado y se mantiene documentado el caso de abstención pendiente.

### 2026-12-23 UTC · Documentación TypeScript

En feat/maintenance-5.9 se amplió el JSDoc de 32 archivos de src, incluidos el comando de indexación, la cola compartida, la recuperación documental y los proveedores. La comparación con HEAD mediante el parser TypeScript sin comentarios confirmó código equivalente. npm run typecheck y npm test con OPENAI_TEST_PYTHON pasaron las 96 pruebas.

## 2026-12-23 UTC · 6.1 · Integración de OpenWebUI en curso

Rama `feat/openwebui-gateway` desde main 4dc330a. Incorporada la fase 6 al roadmap. [Guía de conexión](gateway-release.md#openwebui) con prefijo lab y recuperación sin cambiar el proveedor anterior. El diagnóstico `docker exec -i open-webui python - --ip 192.168.1.39 < ansible/maintenance/checkOpenWebUI.py` consulta solo salud, rechazo anónimo y metadatos de conexión en SQLite. En producción con OpenWebUI 0.8.12 y gateway 5.9 se obtuvo HTTPS 200, inventario anónimo 401 y conexión pendiente. Sin cambios en los servicios de producción.

VM aislada ai-lab-44-vm con el gateway 5.8 restaurado en el ensayo anterior, proveedor sintético en loopback 18114, mínimo de RAM de 1 GiB solo en la VM, sin GPU. El ensayo con prefijo lab comprobó HTTPS, inventario autenticado, JSON y streaming SSE. Se restauró la configuración de conexiones al terminar y se apagó la VM. npm test con ambos SDK pasó 96 pruebas y python3 -m unittest discover -s ansible/maintenance pasó 18.

Pendiente del alta desde la administración por elección del propietario. Validar desde otro equipo la selección de lab.fast y correlacionar el identificador de petición en el gateway 5.9 antes de cerrar 6.1.

### 2026-12-23 UTC · 6.1 · Conexión guardada y tráfico de producción

El diagnóstico desde OpenWebUI 0.8.12 devuelve configured con prefijo lab, HTTPS 200 y rechazo anónimo 401. El journal del gateway 5.9 muestra tres peticiones correlacionadas por request_id con política fast, gemma4:e2b, finalización stop y HTTP 200. Estos eventos no identifican el equipo cliente. El aviso de actualización a 0.14.3 no modificó la instalación. Pendiente confirmar desde qué equipo se probó la interfaz.

### 2026-12-23 UTC · 6.1.1 · OpenWebUI 0.14.3 desplegado

Rama feat/openwebui-gateway. Ventana autorizada tras ensayo. Imagen oficial ghcr.io/open-webui/open-webui:v0.14.3 fijada en Ansible por digest sha256:49abb55aed2a250949a39c37078a997b8ab3df6a4dee1affc3e52f706349d076. Procedimiento en [ansible/README.md](../ansible/README.md#actualización-de-openwebui-611). No había funciones ni herramientas personalizadas registradas.

- VM ai-lab-44-vm. El primer intento detectó el cambio a config(key,value) de la migración 3ff2c63645b8. Se restauró automáticamente 0.8.12 y se comprobó acceso e inferencia simulada. Tras adaptar el diagnóstico, segunda migración correcta. Autenticación de administrador sintético, inventario lab, JSON y streaming verificados. Dos pases del rol docker con inventory.rehearsal.yml y el bind Qdrant existente, ambos ok=16 changed=0 failed=0. VM apagada.
- Producción. Ejecutado upgradeOpenWebUI.py --ip 192.168.1.39 --confirm-window. Contenedor anterior detenido, clonado de volumen verificado por SHA-256, 57 migraciones, SQLite quick_check correcto antes y después, 1 usuario y 3 chats conservados. Clave de firma preservada en el volumen nuevo y CA instalada. CORS limitado a la IP LAN actual y los orígenes locales documentados. Autenticación activa y registro público cerrado.
- Docker healthy, /api/version 0.14.3. Diagnóstico desde el contenedor configured y acceso HTTPS autenticado con la conexión guardada a /v1/models HTTP 200 para fast, balanced, quality y auto. Gateway, Ollama y Qdrant operativos. Falta confirmar una conversación desde el navegador del usuario tras el cambio. Conservar open-webui-pre-0143 detenido y el volumen open-webui original. El volumen actual es open-webui-v0.14.3. Usar los scripts de mantenimiento de esta rama para las copias posteriores porque los anteriores exigen el nombre antiguo.

### 2026-12-23 UTC · 6.1.1 · Validación de herramientas en chats de navegador

Dos peticiones a /v1/chat/completions devolvieron 400 antes de inferencia. El mensaje de producción no permite distinguir tipo incorrecto, lista vacía o exceso de herramientas. El middleware de OpenWebUI 0.14.3 puede añadir herramientas integradas en sesiones de navegador. Se documentó la desactivación por modelo para aislar la causa. En feat/openwebui-gateway se separaron los diagnósticos sin registrar nombres ni esquemas. npm run typecheck y npm test con ambos SDK, 97/97. Sin cambios en el gateway activo. Pendiente comprobar un chat nuevo en la interfaz.

### 2026-12-23 UTC · Comparación rápida de 4K y 64K

feat/openwebui-gateway. Ollama 0.20.5, Radeon 890M, 24 GiB VRAM, 7,4 GiB RAM. Una petición fría por combinación, directa a /api/chat con Gemma 4 Q4_K_M, 148 tokens reales de entrada, 48 de salida, seed 42, temperatura 0 y think false. Evidencia en ~/ai-lab-experiments/results/20261223-ctx61-50Mp con quick.py (PYTHONPATH=$PWD/benchmarks), métricas, muestras y results.csv. /api/ps confirmó 4096 y 65536 y residencia íntegra en GPU en las seis pruebas. Pico VRAM en GiB a 4K y 64K respectivamente: E2B 7,217/7,727, E4B 9,636/10,792, 26B 18,102/19,479. Sin residentes al terminar. Se midió capacidad reservada con entrada corta. No se validaron prompts largos ni herramientas. Producción sin cambios.

### 2026-12-23 UTC · 6.1.2 · Gemma 64K y herramientas de OpenWebUI

Rama `feat/openwebui-gateway`. Contexto de 65 536 tokens para E2B, E4B y 26B con reservas de VRAM actualizadas según el ensayo anterior. Se mantiene la comparación histórica de `gatewayEvaluate.mjs` en 4096. Se aceptan de 0 a 64 herramientas y se comprueba su tamaño antes de compilar esquemas.

OpenWebUI 0.14.3 en VM envió 26 herramientas en un chat sintético con sesión. Con la VM apagada, se reutilizaron esas definiciones en el gateway local, perfil fast, petición de hora mediante get_current_timestamp, think=false, temperatura 0, semilla 42 y máximo 48 tokens. E2B devolvió HTTP 200 y la llamada correcta, 8801 tokens de entrada, 11 de salida y 15,82 s en frío. Ollama confirmó contexto 65536 y residencia completa en GPU. RAM disponible mínima 3573829632 bytes, sin aumento de swap, DIMM máximo 46,75 °C. El ensayo terminó en la llamada, sin ejecutar acciones.

Validación con Node 26.15.1 mediante `npm run typecheck`, `npm test` (98/98) y `python3 -m unittest discover -s ansible/maintenance` (21/21).

**Cierre de 6.1.2 en producción.** El propietario confirmó que OpenWebUI funciona tras el despliegue. Se verificó con `systemctl show ai-backend -p ActiveState -p BindReadOnlyPaths` que el servicio está activo y usa el checkout independiente `~/ai-lab-experiments/releases/6.1.2-4e25b61`. La imagen del contenedor en ejecución coincide con el digest de OpenWebUI 0.14.3 fijado en Ansible. Las métricas de la llamada a la herramienta corresponden al ensayo local. Conservar `5.9-54c67e9` para recuperación.

Siguiente paso acordado en el [roadmap](ROADMAP.md) · 6.2, biblioteca RAG inicial.

### 2026-12-23 UTC · 6.2 · Biblioteca inicial preparada

Rama `feat/rag-library-6.2` desde main `2985af2`. El propietario autorizó compartir tres guías sin datos privados y solicitó preparar el release. El backend activo sigue en 6.1.2. Se publicó únicamente [docs/library](library) en Qdrant local como `ai_lab_rag_guides`, revisión v2 `5ac64376508123e11cc2272c0fdc296cbaf9da6ab112802f9a5660f3e4cc672e`. La CLI usó un gateway temporal en loopback. La revisión coincide con la ensayada. Qdrant confirmó estado green, tres puntos de 768 dimensiones y distancia coseno. Ollama quedó sin residentes.

- GEEKOM, RAM general 7,4 GiB y VRAM 24 GiB. Ollama 0.20.5, EmbeddingGemma 300M y E2B a 65 536 tokens. Qdrant temporal en 16333. Con `RAG_TEST_QDRANT_URL=http://127.0.0.1:16333 node benchmarks/ragEvaluate.mjs /tmp/rag62.json`, umbral 0,35, semilla 42, temperatura 0 y salida 192, se obtuvo Recall@5 de 12/12, cuatro respuestas revisadas con citas correctas y cuatro abstenciones, incluido el caso 7. [Resultados sintéticos](../benchmarks/baselines/2026-12-23-rag/guides-regression.json). Tras añadir la comprobación de cantidades se verificó que el filtro final conserva las ocho respuestas.
- Ensayo con OpenWebUI 0.14.3 aislado, sesión de prueba y peticiones autenticadas a `/api/chat/completions`, modelo `lab.rag-fast`, texto sin herramientas. Una primera ejecución se interrumpió por incremento de swap superior a 256 MiB. Tras liberar el modelo y estabilizar los recursos se detectaron dos problemas. Al omitir think se agotaban los 192 tokens. Además E2B confundía el número de vectores con su dimensión. Se desactivó el razonamiento en RAG y se añadió una comprobación literal de cantidades y unidades en las fuentes. La prueba final devolvió HTTP 200 para las tres consultas, 64 herramientas con cita de herramientas.md, abstención sin citas sobre el total de vectores y 768 dimensiones con cita de biblioteca.md. Se retiraron los contenedores de prueba.
- Validación con Node 26.15.1, `npm run typecheck`, `npm test` (101/101), `python3 -m unittest discover -s ansible/maintenance` (23/23) y sintaxis Ansible local y remota. Pendiente aplicar el release con `--rag-guides`, comprobar ambas convergencias y repetir la [prueba en el navegador](rag-chat.md#comprobación-en-openwebui). Conservar la unidad y el release 6.1.2 para recuperación.

### 2026-12-23 UTC · 6.2.1 · Compatibilidad de RAG con OpenWebUI

En `feat/rag-library-6.2`, systemd confirmó el release activo `6.2-91cc10a`. El navegador mostró el rechazo de RAG para una consulta de texto y el gateway registró HTTP 422. La prueba anterior omitía las definiciones automáticas. No se inspeccionó la petición privada. El parche excluye las herramientas ofrecidas de la generación documental y mantiene el rechazo de llamadas y resultados en el historial.

`npm run typecheck` y `npm test` (103/103). Prueba local SSE con las 26 definiciones de la sesión sintética de OpenWebUI 0.14.3, `rag-fast`, biblioteca publicada, temperatura 0, semilla 42 y máximo 192 tokens. La pregunta sobre el límite de herramientas devolvió HTTP 200, 64 herramientas, referencia a herramientas.md y cierre [DONE] en 6,65 s. Sin modelos residentes al finalizar. No requiere reindexación. Mantener 6.2-91cc10a para recuperación.

### 2026-12-23 UTC · Cierre de la fase 6.2

Rama `feat/rag-library-6.2`. A las 21:15 UTC, `systemctl show ai-backend -p ActiveState -p BindReadOnlyPaths` confirmó el servicio activo desde `6.2.1-fddd267`. La consulta local a `/collections/ai_lab_rag_guides` devolvió estado `green` y tres puntos.

El propietario comprobó en OpenWebUI con `lab.rag-fast` los dos casos de aceptación de la [biblioteca inicial](rag-chat.md#comprobación-en-openwebui).

- El límite de 64 herramientas por petición de chat normal apareció con la referencia [S1] a `herramientas.md`, sección «Herramientas de OpenWebUI», líneas 1–5.
- Al preguntar por el total de vectores de la colección, el gateway devolvió el aviso bilingüe de información insuficiente sin citas. Esa cifra no figura en las guías.

La indexación sigue siendo manual. El siguiente paso es 6.3, indexación automática con recuperación de la revisión anterior.

### 2026-12-24 UTC · Dependencias de Ansible en CI

En `feat/rag-library-6.2`, GitHub Actions falló al consultar versiones de `community.library_inventory_filtering_v1` en Galaxy. El workflow instala Ansible 9.2.0 y core 2.16.14 desde PyPI y resuelve las colecciones incluidas con `ansible-galaxy collection install --offline -r ansible/requirements.yml`. En un entorno virtual limpio se comprobó que las cuatro colecciones fijadas ya estaban instaladas y que los perfiles remoto, local y de ensayo pasaban `--syntax-check`.
