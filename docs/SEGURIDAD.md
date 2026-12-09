# Seguridad y copias de seguridad

Guía para proteger los datos de los pacientes: copias de Firestore y verificación
en dos pasos. Todos los comandos son para PowerShell.

> Los comandos de `gcloud` llevan `--project=bot-whatsapp-demo-9c4c8` porque gcloud usa por defecto el último proyecto que se configuró en esa computadora, que puede ser otro. Verificalo con `gcloud config get-value project`.

> Antes de empezar: el proyecto tiene que estar en el plan **Blaze** (las copias
> programadas y la recuperación a un momento puntual lo requieren y cobran el
> almacenamiento que usan). Con pocos clientes el costo es bajo, pero revisalo en
> la página de precios de Firestore.

## 1. Copias de seguridad de Firestore

Se usan dos cosas que se complementan:

| Qué | Para qué sirve | Cuánto guarda |
|---|---|---|
| **Copias programadas** | Volver a como estaba la base un día determinado | Diaria hasta 14 semanas; solo se permite una diaria y una semanal por base |
| **Recuperación a un momento puntual (PITR)** | Deshacer un borrado o un cambio equivocado, al minuto | Los últimos 7 días |

### 1.1 Ver cómo se llama la base

```powershell
firebase firestore:databases:list
```

Normalmente es `(default)`. Si es otra, reemplazala en los comandos de abajo.

### 1.2 Crear las copias programadas

```powershell
# Una por día, se conservan 7 días
firebase firestore:backups:schedules:create --database '(default)' --recurrence DAILY --retention 7d

# Una por semana (domingos), se conservan 14 semanas
firebase firestore:backups:schedules:create --database '(default)' --recurrence WEEKLY --day-of-week SUNDAY --retention 14w
```

Los horarios de las copias no se pueden elegir. Para ver que quedaron creadas:

```powershell
firebase firestore:backups:schedules:list --database '(default)'
```

### 1.3 Activar la recuperación a un momento puntual (PITR)

Con la consola de Google Cloud: **Firestore → Bases de datos → tu base → Recuperación ante desastres → Editar → Habilitar la recuperación a un momento puntual → Guardar**.

O con gcloud:

```powershell
gcloud firestore databases update --database='(default)' --enable-pitr --project=bot-whatsapp-demo-9c4c8
```

Después de activarla, la ventana de 7 días se va llenando de a poco: no se puede volver 7 días atrás desde el primer momento.

### 1.4 Cómo restaurar

Una restauración **siempre crea una base nueva**: el destino no puede existir. Hay dos formas:

**A. Probar sin tocar nada (recomendado primero).** Se restaura a una base con otro nombre y se mira ahí:

```powershell
gcloud firestore backups list --project=bot-whatsapp-demo-9c4c8
gcloud firestore databases restore --source-backup=projects/bot-whatsapp-demo-9c4c8/locations/LOCACION/backups/ID_DE_LA_COPIA --destination-database=restaurada --project=bot-whatsapp-demo-9c4c8
```

El panel y las funciones siguen apuntando a `(default)`, así que esta base sirve para revisar o copiar datos puntuales.

**B. Reemplazar la base actual (solo si es imprescindible).** Es destructivo: se borra la base y se restaura con el mismo nombre. Mientras tanto el sistema queda caído.

```powershell
gcloud firestore databases delete --database='(default)' --project=bot-whatsapp-demo-9c4c8
# esperar al menos 5 minutos
gcloud firestore databases restore --source-backup=projects/bot-whatsapp-demo-9c4c8/locations/LOCACION/backups/ID_DE_LA_COPIA --destination-database='(default)' --project=bot-whatsapp-demo-9c4c8
```

`LOCACION` e `ID_DE_LA_COPIA` salen de `gcloud firestore backups list`. Después de restaurar, volvé a desplegar índices y reglas: `firebase deploy --only firestore`.

> Hacé un simulacro (forma A) una vez, antes de tener clientes reales, para saber que el procedimiento funciona y cuánto tarda.

## 2. Verificación en dos pasos (2FA)

El panel ya trae el botón **Seguridad** (menú lateral): cada persona activa su 2FA con una app autenticadora (Google Authenticator, Authy, Microsoft Authenticator). Al ingresar, además de la contraseña, se pide el código de 6 dígitos.

Para que funcione hay que habilitarlo una vez en el proyecto:

1. En la consola de Firebase, **Authentication → Configuración → Actualizar a Identity Platform** (requiere plan Blaze; revisá los precios de Identity Platform).
2. Habilitar el segundo factor TOTP:

   ```powershell
   cd C:\Users\mna_9\bot-whatsapp
   gcloud auth application-default login
   node scripts/habilitar-totp.js
   ```

3. Desplegar el panel (`firebase deploy --only hosting`) y entrar a **Seguridad → Activar verificación en dos pasos**.

Notas:
- El email de la cuenta tiene que estar verificado; si no, el panel manda el enlace de verificación.
- Por ahora el 2FA es **voluntario**: cada persona lo activa en su cuenta. Conviene activarlo primero en el superadmin y en los administradores de cada consultorio.
- Quien pierda el celular no podrá ingresar. Tené siempre otro administrador que pueda ayudar, y no actives el 2FA en la única cuenta de un consultorio sin tener esa salida.
