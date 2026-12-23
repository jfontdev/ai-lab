# Gateway · Actualización y recuperación

## Preparación

Identificar el release activo con `systemctl show ai-backend -p BindReadOnlyPaths` y conservarlo para recuperación. Comprobar IP LAN, sesiones, espacio libre, firewall y estado de los servicios. Usar una ventana autorizada porque el backup pausa los contenedores y la activación reinicia el backend. Si hay una biblioteca RAG, preparar la [migración v2](../docs/rag-index.md) antes de cambiar el servicio.

Crear un release separado a partir del commit revisado:

```bash
git worktree add --detach ~/ai-lab-experiments/releases/5.9-REVIEWED REVIEWED_COMMIT
cd ~/ai-lab-experiments/releases/5.9-REVIEWED
npm ci
npm run build
```

Usar Node 26.15.1 según `.nvmrc`. La CA existente puede emitir un certificado para la IP nueva mediante el siguiente comando. Se genera una nueva clave de servidor y se mantiene la CA pública y clave Bearer existentes. El directorio de salida debe ser nuevo y privado.

```bash
python3 ansible/maintenance/renewGatewayCertificate.py \
  --ca-bundle /private/original-ca-bundle --ip LAN_IPV4 --output /private/new-leaf-bundle
```

Verificar que el certificado CA es idéntico al activo, que la nueva hoja coincide con la clave y su SAN es la dirección LAN vigente. La clave CA y passphrase permanecen en la ubicación protegida original.

## Ventana de mantenimiento autorizada

El comando de actualización revisado agrupa los pasos siguientes y solicita sudo de forma interactiva en el terminal del propietario:

```bash
sudo python3 ansible/maintenance/deployGatewayRelease.py \
  --commit REVIEWED_COMMIT --ip LAN_IPV4 --leaf-bundle /private/new-leaf-bundle \
  --label release-5.9-REVIEWED --confirm-window
```

La herramienta verifica el commit detached, la CA, dirección, bind de datos, servicios y memoria, toma la copia verificada y ejecuta dos convergencias. Recupera la unidad anterior con la nueva dirección si falla la activación del gateway. Después comprueba autenticación y una inferencia E2B acotada, con guarda de memoria y temperatura. La conexión OpenWebUI queda lista para añadir desde la UI administrativa, según la preferencia del propietario.

La copia incluye `gateway-release.json` para el gateway compilado. Contrastar ruta, commit y SHA-256 del entrypoint antes de restaurar. Comprobar que la segunda convergencia devuelve changed=0.

Si se interrumpe la inferencia tras verificar HTTPS, el gateway sigue activo. Una vez libres los recursos, repetir solo la verificación durante la ventana autorizada. Este comando ejecuta inferencia E2B y no repite backup ni despliegue.

```bash
sudo python3 ansible/maintenance/deployGatewayRelease.py --verify-only --ip LAN_IPV4 --confirm-window
```

Dejar RAG deshabilitado hasta que se publique una biblioteca autorizada; habilitar llama.cpp solo con artefactos, identidad y credenciales ya provisionados según su documentación. En OpenWebUI añadir la conexión HTTPS OpenAI-compatible según [la guía de release](../docs/gateway-release.md) usando el token existente. Confirmar autenticación negativa, inventario, JSON y streaming desde un cliente LAN distinto, y probar una única inferencia E2B acotada con `ollama ps` y métricas del journal. Verificar no exposición de Ollama y Qdrant y conservar evidencia sin secretos. No publicar la clave API en argumentos de shell, logs ni Git.

## Rollback de una actualización del gateway

Si falla la recuperación automática durante la activación, detener el backend nuevo. Validar `SHA256SUMS` de la copia de mantenimiento y extraer `configuration.tar.gz` en un directorio de recuperación privado para inspeccionarlo. Restaurar **solo** la unidad `ai-backend.service` anterior a partir de esa copia, verificando los bind mounts al release conservado que figura en el manifiesto. Si cambió la IP desde el release anterior, adaptar únicamente `Environment=HOST` de esa unidad recuperada a la IP vigente y conservar el certificado renovado al mismo CA, porque el certificado anterior no identifica la dirección nueva. Conservar el token, firewall y contenedores activos. Recargar systemd y arrancar la unidad recuperada. Verificar `/health` y `/chat` HTTPS autenticado. Desactivar la conexión nueva OpenAI-compatible en la administración de OpenWebUI si se añadió. La CA pública preservada puede permanecer en el contenedor. El rollback inicial `rollback.py` de 4.4 restaura una política anterior y no corresponde a esta actualización.

Si fuera necesario recuperar datos, inspeccionar primero las copias extraídas a rutas independientes. Mantener el contenedor `qdrant-pre-rebind` detenido y el bind original; no iniciar dos contenedores sobre el mismo almacenamiento. La restauración de datos requiere una decisión específica del propietario.
