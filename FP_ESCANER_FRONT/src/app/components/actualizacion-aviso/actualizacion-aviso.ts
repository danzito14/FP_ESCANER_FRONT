import { Component, inject } from '@angular/core';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import { faCloudArrowDown, faRotate } from '@fortawesome/free-solid-svg-icons';

import { ActualizacionService } from '../../core/actualizacion.service';

/**
 * Aviso flotante (esquina inferior izquierda) de la auto-actualización del APK:
 * descargando con %, lista para instalar (con «Instalar ahora») o instalando.
 * Fuera del APK Android el servicio nunca sale de 'inactivo', así que no se ve.
 */
@Component({
  selector: 'app-actualizacion-aviso',
  imports: [FaIconComponent],
  templateUrl: './actualizacion-aviso.html',
  styleUrl: './actualizacion-aviso.scss',
})
export class ActualizacionAviso {
  protected readonly act = inject(ActualizacionService);
  protected readonly iconDescarga = faCloudArrowDown;
  protected readonly iconInstalar = faRotate;
}
