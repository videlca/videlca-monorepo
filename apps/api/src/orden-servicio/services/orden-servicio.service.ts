import { BadRequestException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, EntityManager, In, Not, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';

import { subMonths, startOfMonth, endOfMonth } from 'date-fns';

import { PaginationDto, EnviarCorreoDto } from '../../common/dto';
import { PaginationOption } from '../../common/interfaces/pagination.interface';
import { EstadoAppInterface } from '../../common/interfaces/estado-app.interface';

import { User } from '../../users/entities/user.entity';
import { Servicio } from '../../servicios/entities/servicio.entity';
import { EstadoOrdenServicio as EstadoOrdenEntity, Ciudad } from "../../common/entities";
import { SendMailOptions } from '../../common/services/email/email.service';

import { EstadoOrdenServicioService, EmailService, CorreoDefaultService, FestivosService, UbicacionService } from '../../common/services';
import { LocacionService, ClientesService } from '../../clientes/services';
import { TarifasService, TarifaHoraService, TarifaHoraDescripcionService } from '../../tarifas/services';
import { TipoHorarioService } from '../../servicios/services';
import { ReporteOrdenServicioService } from '../../reportes/services';
import { PeriodosService } from '../../periodos/periodos.service';

import { EstadoOrdenServicio } from '../../common/interfaces/estado-orden-servicio.interface';
import { TipoHorarioInterface } from 'src/servicios/interfaces/tipo-horario.interface';
import { TipoServicioInterface } from '../../servicios/interfaces/tipo-servicio.interface';
import { TipoTarifaInterface } from '../../tarifas/interfaces/tipo-tarifa.interface';
import { TipoHoraDescripcionInterface } from '../../tarifas/interfaces/tipo-hora-descripcion.interface';
import { OrigenServicioEnum } from '../interfaces/origen-servicio.interface';

import { Tarifa } from '../../tarifas/entities';
import { Locacion, Cliente, Correo } from '../../clientes/entities';
import { CorreoDefault } from '../../common/entities';
import type { NotificacionCreacionOrden } from '../dto/orden-servicio/crear-orden-con-notificacion.dto';

import {
  OrdenServicio,
  OrdenServicioId,
  OrdenServicioIdAnulado,
  OrdenServicioDetalle,
} from '../entities';
import { Liquidacione } from '../../liquidaciones/entities/liquidacione.entity';

import {
  CreateOrdenServicioDto,
  UpdateOrdenServicioDto,
  UpdateOrdenServicioDetalleDto,

  // VALIDACIONES CREACION
  ValidarIdOrdenServicioDto,
  ValidarFechasOrdenServicioDto,
  ValidarHorarioServicioDto,
  PrecioOrdenDto,
  PrecioOrdenServicioItemDto,
  ValidarEmpleadosDisponiblesDto,
  ValidarRangoHorarioPersonalOrdenDto,

  // VALIDACIONES ACTUALIZACION
  UpdateValidarFechaOrdenServicioDto,

  // ANULAR ORDEN
  AnularIdOrdenServicioDto,

  // FILTRO
  FilterOrdenServicioDto,
  OrdenServicioFilterColumn,

  // INICIO
  GetReporteInicioDto
} from '../dto';

// PATRON DE DIAS DE LA SEMANA EN QUE SE PRESTA UN SERVICIO DEL CATALOGO DENTRO DE UNA ORDEN (ver OrdenServicioDetalle)
interface PatronDiasSemana {
  lunes: boolean;
  martes: boolean;
  miercoles: boolean;
  jueves: boolean;
  viernes: boolean;
  sabado: boolean;
  domingo: boolean;
  incluyeFestivos: boolean;
}

const CAMPOS_PATRON_DIAS: (keyof PatronDiasSemana)[] = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo', 'incluyeFestivos'];

@Injectable()
export class OrdenServicioService {

  private readonly logger = new Logger('OrdenServicioService');

  private defaultLimit: number; // valor de la cantidad por defecto que se va a retornar en una consulta 

  constructor(
    @InjectRepository(OrdenServicio)
    private readonly ordenServicioRepository: Repository<OrdenServicio>,
    @InjectRepository(OrdenServicioId)
    private readonly ordenServicioIdRepository: Repository<OrdenServicioId>,
    @InjectRepository(OrdenServicioIdAnulado)
    private readonly ordenServicioIdAnuladoRepository: Repository<OrdenServicioIdAnulado>,
    @InjectRepository(OrdenServicioDetalle)
    private readonly ordenServicioDetalleRepository: Repository<OrdenServicioDetalle>,
    private readonly estadoOrdenService: EstadoOrdenServicioService,
    private readonly locacionService: LocacionService,
    private readonly ubicacionService: UbicacionService,
    private readonly clientesService: ClientesService,
    private readonly tarifasService: TarifasService,
    private readonly tarifaHoraService: TarifaHoraService,
    private readonly tarifaHoraDescripcionService: TarifaHoraDescripcionService,
    private readonly tipoHorarioService: TipoHorarioService,
    private readonly periodosService: PeriodosService,
    private readonly festivosService: FestivosService,
    private readonly emailService: EmailService, // Servicio de email para envio de correos
    private readonly correoDefaultService: CorreoDefaultService, // Servicio para obtener el email por defecto
    private readonly reporteOrdenServicioService: ReporteOrdenServicioService, // Servicio para generar reportes
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
  ) {
    this.defaultLimit = this.configService.get<number>('defaultLimit');
  }

  async validarOrdenServicioId(validarIdOrdenServicioDto: ValidarIdOrdenServicioDto) {

    const ordenServicioId = await this.ordenServicioIdRepository.findOneBy({
      descripcionId: validarIdOrdenServicioDto.descripcionId
    });

    if (ordenServicioId) {
      throw new BadRequestException(`El ID "${validarIdOrdenServicioDto.descripcionId}" ya existe`);
    }

    return true

  }

  // CREA LA ORDEN Y ENVIA EL CORREO DE CREACION EN UNA SOLA TRANSACCION: el correo se envia ANTES del commit, asi
  // que si falla (o falla cualquier otra cosa) se hace rollback y la orden no queda guardada
  async create(createOrdenServicioDto: CreateOrdenServicioDto, user: User, notificacion: NotificacionCreacionOrden) {

    // VERIFICAR QUE NO EXISTA EL NUMERO DE ORDEN
    const existeNumeroOrden = await this.ordenServicioIdRepository.findOneBy({
      descripcionId: createOrdenServicioDto.numeroOrdenServicio
    });

    if (existeNumeroOrden) {
      throw new BadRequestException(`El ID "${createOrdenServicioDto.numeroOrdenServicio}" ya existe`);
    }

    // FECHA INICIO ORDEN SERVICIO

    const fechaInicioSplit = createOrdenServicioDto.fechaInicio.toISOString().split('T')[0];

    const [añoInicio, mesInicio, diaInicio] = fechaInicioSplit.split('-').map(Number);

    const fechaInicioOrden = new Date(añoInicio, mesInicio - 1, diaInicio);

    // FECHA FIN ORDEN SERVICIO

    let fechaFinOrden = createOrdenServicioDto.fechaFin != null ? new Date(createOrdenServicioDto.fechaFin) : null;

    // Validar que las fechas sean lógicamente correcto
    if (createOrdenServicioDto.fechaFin != null) {

      // FECHA FIN ORDEN SERVICIO

      const fechaFinSplit = createOrdenServicioDto.fechaFin.toISOString().split('T')[0];

      const [añoFin, mesFin, diaFin] = fechaFinSplit.split('-').map(Number);

      fechaFinOrden = new Date(añoFin, mesFin - 1, diaFin);

      if (fechaInicioOrden > fechaFinOrden) {

        throw new BadRequestException('La fecha de fin debe ser posterior a la fecha de inicio');

      }

    }

    // FECHA CREACION ORDEN SERVICIO

    const fechaCreacionSplit = createOrdenServicioDto.fechaCreacion.toISOString().split('T')[0];

    const [añoCreacion, mesCreacion, diaCreacion] = fechaCreacionSplit.split('-').map(Number);

    const fechaCreacionOrden = new Date(añoCreacion, mesCreacion - 1, diaCreacion);

    // OBTENER LAS TARIFAS DE CADA SERVICIO DE LA ORDEN (se reutilizan mas abajo, evita volver a consultarlas)
    const tarifasPorItem = new Map<number, Tarifa>();

    for (const detalleDto of createOrdenServicioDto.servicios) {

      if (!tarifasPorItem.has(detalleDto.idTarifa)) {
        tarifasPorItem.set(detalleDto.idTarifa, await this.tarifasService.findOne(detalleDto.idTarifa));
      }

    }

    // DETERMINAR EL TIPO DE SERVICIO DE LA ORDEN A PARTIR DE LOS SERVICIOS SELECCIONADOS (todos deben ser del mismo tipo):
    // "Monitoreo de alarmas" siempre se asigna directamente a un cliente (idCliente), nunca tiene locacion.
    // "Vigilancia y escolta" se puede asignar a una locacion (idLocacion) O directamente a un cliente (idCliente) -
    // exactamente uno de los dos, nunca ambos ni ninguno
    const tiposServicioOrden = new Set(
      [...tarifasPorItem.values()].map(tarifa => tarifa.idServicio.idTipoServicio.nombre)
    );

    if (tiposServicioOrden.size > 1) {
      throw new BadRequestException('Todos los servicios de la orden deben ser del mismo tipo de servicio');
    }

    const esOrdenMonitoreo = tiposServicioOrden.has(TipoServicioInterface.MONITOREO_ALARMAS);

    // MONITOREO DE ALARMAS: UN SOLO SERVICIO POR ORDEN, CON SU CANTIDAD (ej. 500 alarmas en una sola fila). Vigilancia y
    // escolta sigue con una fila por unidad (cada una puede tener su propio horario y dias), siempre con cantidad 1
    if (esOrdenMonitoreo && createOrdenServicioDto.servicios.length !== 1) {
      throw new BadRequestException('Una orden de Monitoreo de alarmas debe tener un solo servicio; indique cuantas unidades en el campo cantidad');
    }

    if (!esOrdenMonitoreo && createOrdenServicioDto.servicios.some(servicio => (servicio.cantidad ?? 1) !== 1)) {
      throw new BadRequestException('Solo los servicios de Monitoreo de alarmas pueden tener una cantidad mayor a 1; en Vigilancia y escolta cada unidad se agrega por separado');
    }

    if (createOrdenServicioDto.idLocacion && createOrdenServicioDto.idCliente) {
      throw new BadRequestException('Debe seleccionar solo una locacion o un cliente para la orden, no ambos');
    }

    let locacion: Locacion | null = null;
    let cliente: Cliente | null = null;
    let ciudad: Ciudad | null = null;

    if (esOrdenMonitoreo) {

      if (!createOrdenServicioDto.idCliente) {
        throw new BadRequestException('Debe seleccionar un cliente para una orden de servicio de tipo "Monitoreo de alarmas"');
      }

      cliente = await this.clientesService.findOne(createOrdenServicioDto.idCliente);

    } else if (createOrdenServicioDto.idLocacion) {

      locacion = await this.locacionService.findOne(createOrdenServicioDto.idLocacion);

    } else if (createOrdenServicioDto.idCliente) {

      // VIGILANCIA ASIGNADA DIRECTO A UN CLIENTE: no hay puesto del que sacar la ciudad (y con ella el centro de costos
      // de la interfase), asi que se pide explicitamente
      if (!createOrdenServicioDto.idCiudad) {
        throw new BadRequestException('Debe seleccionar una ciudad para una orden de servicio de tipo "Vigilancia y escolta" asignada directamente a un cliente');
      }

      cliente = await this.clientesService.findOne(createOrdenServicioDto.idCliente);
      ciudad = await this.ubicacionService.findOneCiudad(createOrdenServicioDto.idCiudad);

    } else {

      throw new BadRequestException('Debe seleccionar una locacion o un cliente para una orden de servicio de tipo "Vigilancia y escolta"');

    }

    // SI LA ORDEN ES INDEFINIDA (SIN FECHA FIN), NINGUN SERVICIO PUEDE SER DE TIPO TARIFA "POR SERVICIO" (recogida de
    // dinero): ese tipo de tarifa se cobra por cada dia exacto, por lo que la orden debe tener si o si fecha de fin
    if (createOrdenServicioDto.fechaFin == null) {

      const tieneServicioPorServicio = [...tarifasPorItem.values()].some(
        tarifa => tarifa.idServicio.idTipoTarifa.nombre === TipoTarifaInterface.SERVICIO
      );

      if (tieneServicioPorServicio) {
        throw new BadRequestException('La orden debe tener fecha de fin, ya que tiene un servicio con tipo de tarifa "por servicio" (recogida de dinero)');
      }

    }

    // COBRO PARCIAL MENSUAL (opcional): rango de dias de cada mes que se cobra al liquidar (ej: del 1 al 15). Solo
    // aplica a ordenes indefinidas de catalogo, y el rango siempre queda dentro del mismo mes
    const { diaInicioCobro, diaFinCobro } = createOrdenServicioDto;
    const tieneCobroParcial = diaInicioCobro != null || diaFinCobro != null;

    if (tieneCobroParcial) {

      if (diaInicioCobro == null || diaFinCobro == null) {
        throw new BadRequestException('Para el cobro parcial mensual se deben enviar el dia de inicio y el dia de fin de cobro');
      }

      if (diaInicioCobro > diaFinCobro) {
        throw new BadRequestException('El dia de inicio de cobro no puede ser mayor al dia de fin de cobro (el rango de cobro debe quedar dentro del mismo mes)');
      }

      if (createOrdenServicioDto.fechaFin != null) {
        throw new BadRequestException('El cobro parcial mensual solo aplica para ordenes indefinidas (sin fecha de fin)');
      }

      if (createOrdenServicioDto.origenServicio !== OrigenServicioEnum.CATALOGO) {
        throw new BadRequestException('El cobro parcial mensual solo aplica para ordenes de origen catalogo');
      }

    }

    // ESTADO INICIAL DE LA ORDEN SEGUN SUS FECHAS (mismas reglas de la edicion y del proceso automatico diario,
    // ver estadoSegunFechas). Ej: una orden creada con fecha de fin hoy o en el pasado queda TERMINADO
    const estadoOrdenServicio = await this.calcularEstadoSegunFechas(
      this.fechaYMD(fechaInicioOrden),
      createOrdenServicioDto.fechaFin != null ? this.fechaYMD(fechaFinOrden) : null,
    );

    // Usar QueryRunner para transacción manual. Se abre aca (y no al inicio) para que las validaciones de arriba,
    // que lanzan errores, no dejen una transaccion abierta y una conexion sin liberar
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {

      // Primero crear el OrdenServicioId
      const numeroOrden = queryRunner.manager.create(OrdenServicioId, {
        descripcionId: createOrdenServicioDto.numeroOrdenServicio,
        anulado: false
      });

      const savedNumeroOrden = await queryRunner.manager.save(OrdenServicioId, numeroOrden);

      // Crear la orden sin los servicios primero
      const ordenServicio = queryRunner.manager.create(OrdenServicio, {
        ordenServicioId: savedNumeroOrden,
        idUsuarioCreacion: user,
        idEstadoOrdenServicio: estadoOrdenServicio,
        idLocacion: locacion,
        idCliente: cliente,
        idCiudad: ciudad,
        origenServicio: createOrdenServicioDto.origenServicio,
        fechaInicio: fechaInicioOrden,
        fechaInicioOrden: fechaInicioOrden,
        fechaFin: createOrdenServicioDto.fechaFin ? fechaFinOrden : null,
        fechaFinOrden: createOrdenServicioDto.fechaFin ? fechaFinOrden : null,
        diaInicioCobro: tieneCobroParcial ? diaInicioCobro : null,
        diaFinCobro: tieneCobroParcial ? diaFinCobro : null,
        precioTotal: null,
        fechaCreacion: fechaCreacionOrden,
        fechaActualizacion: fechaCreacionOrden
      });

      const savedOrdenServicio = await queryRunner.manager.save(OrdenServicio, ordenServicio);

      // EL DESGLOSE (idTarifa, horas, precios) YA SE CALCULO PREVIAMENTE EN /obtener-precio Y SE RECIBE TAL CUAL SE
      // ENTREGO ALLA, NO SE VUELVE A CALCULAR AQUI. Solo se recalcula el precioTotal de la orden como la suma de los
      // precios de cada fila del desglose, en vez de confiar en un precioTotal que envie el front directamente
      let precioTotalCalculado = 0;

      for (const detalleDto of createOrdenServicioDto.servicios) {

        const tarifa = tarifasPorItem.get(detalleDto.idTarifa);

        // Si la orden es indefinida (sin fecha fin) todos los valores de precio quedan en null, ya que se cobra mes a mes al liquidar/finalizar
        const detalleOrden = queryRunner.manager.create(OrdenServicioDetalle, {
          idOrdenServicio: savedOrdenServicio,
          idTarifa: tarifa,
          horaInicio: detalleDto.horaInicio,
          horaFin: detalleDto.horaFin,
          fecha: detalleDto.fecha ?? null,
          lunes: detalleDto.lunes ?? true,
          martes: detalleDto.martes ?? true,
          miercoles: detalleDto.miercoles ?? true,
          jueves: detalleDto.jueves ?? true,
          viernes: detalleDto.viernes ?? true,
          sabado: detalleDto.sabado ?? true,
          domingo: detalleDto.domingo ?? true,
          incluyeFestivos: detalleDto.incluyeFestivos ?? true,
          // Unidades que representa la fila (solo monitoreo; los precios recibidos ya son el total de esas unidades)
          cantidad: esOrdenMonitoreo ? (detalleDto.cantidad ?? 1) : 1,
          cantidadHoras: createOrdenServicioDto.fechaFin != null ? (detalleDto.cantidadHoras ?? null) : null,
          costosDirectos: createOrdenServicioDto.fechaFin != null ? (detalleDto.costosDirectos ?? null) : null,
          seguroVida: createOrdenServicioDto.fechaFin != null ? (detalleDto.seguroVida ?? null) : null,
          costosDirectosSeguroVida: createOrdenServicioDto.fechaFin != null ? (detalleDto.costosDirectosSeguroVida ?? null) : null,
          aui: createOrdenServicioDto.fechaFin != null ? (detalleDto.aui ?? null) : null,
          precioAntesIva: createOrdenServicioDto.fechaFin != null ? (detalleDto.precioAntesIva ?? null) : null,
          iva: createOrdenServicioDto.fechaFin != null ? (detalleDto.iva ?? null) : null,
          precio: createOrdenServicioDto.fechaFin != null ? (detalleDto.precio ?? null) : null,
        });

        await queryRunner.manager.save(OrdenServicioDetalle, detalleOrden);

        precioTotalCalculado += detalleDto.precio ?? 0;

      }

      // SI LA ORDEN ES DEFINIDA, EL PRECIO TOTAL DE LA ORDEN SE RECALCULA COMO LA SUMA DE LOS PRECIOS DE CADA FILA DEL DESGLOSE
      if (createOrdenServicioDto.fechaFin != null) {

        savedOrdenServicio.precioTotal = Math.round(precioTotalCalculado);

        await queryRunner.manager.save(OrdenServicio, savedOrdenServicio);

      }

      // CORREO DE CREACION ANTES DEL COMMIT: la orden se lee dentro de la misma transaccion (aun no esta confirmada)
      // para armar el PDF. Si el envio falla, el catch hace rollback y la orden no queda guardada
      // Sin destinatarios elegidos en el paso final: correo automatico a los contactos del puesto (o del cliente) que
      // quieren aviso del estado en que quedo la orden y a los correos de aplicacion de "creacion orden de servicio"
      const destinatarios = notificacion.destinatarios ?? await this.destinatariosAutomaticosCreacion(
        locacion?.idLocacion,
        cliente?.idCliente,
        estadoOrdenServicio.idEstadoOrdenServicio,
      );

      if (destinatarios.length) {
        const ordenCompleta = await this.findOneOrdenRelations(savedOrdenServicio.idOrdenServicio, queryRunner.manager);
        await this.notificationEmail(ordenCompleta, { ...notificacion, destinatarios });
      }

      await queryRunner.commitTransaction();

      return savedOrdenServicio;

    } catch (error) {

      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }

      throw error;

    } finally {

      await queryRunner.release();

    }


  }

  // CONSTRUYE LA FRASE QUE IDENTIFICA A QUIEN VA DIRIGIDA LA ORDEN EN LOS CORREOS DE NOTIFICACION: EL PUESTO (LOCACION)
  // SI ES VIGILANCIA Y ESCOLTA, O EL CLIENTE DIRECTAMENTE SI ES MONITOREO DE ALARMAS (idLocacion es null en ese caso)
  private construirFraseEntidadOrden(ordenServicio: OrdenServicio): string {

    if (ordenServicio.idLocacion) {

      const nombreResponsable = `${ordenServicio.idLocacion.primerNombreResponsable} ${ordenServicio.idLocacion.primerApellidoResponsable}`.trim();

      return nombreResponsable
        ? `el puesto <b>${ordenServicio.idLocacion.nombre}</b> el cual tiene como responsable a <b>${nombreResponsable}</b>`
        : `el puesto <b>${ordenServicio.idLocacion.nombre}</b>`;

    }

    return `el cliente <b>${ordenServicio.idCliente?.nombre ?? ''}</b>`;

  }

  // ENVIAR CORREO PARA INFORMAR CREACION DE ORDEN DE SERVICIO: PDF de la orden, mensaje adicional (opcional) e
  // imagenes adjuntas (ej. la foto del vigilante). Nada de esto se guarda, solo viaja en el correo
  private async notificationEmail(
    ordenServicio: OrdenServicio,
    notificacion: NotificacionCreacionOrden,
  ) {

    const emails = notificacion.destinatarios ?? [];

    const descripcionEntidad = this.construirFraseEntidadOrden(ordenServicio);

    // Mensaje escrito por el usuario: se escapa (no se interpreta como HTML) y se respetan los saltos de linea
    const mensajeHtml = notificacion.mensaje
      ? notificacion.mensaje
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/\r?\n/g, '<br>')
      : null;

    const bloqueMensaje = mensajeHtml
      ? `
            <div style="margin: 0 0 20px; padding: 15px 18px; background: #f4f8fc; border-left: 4px solid #0055a5; border-radius: 6px; text-align: left; font-size: 15px; line-height: 1.6;">
              <b>Información adicional:</b><br>${mensajeHtml}
            </div>`
      : '';

    const textoImagenes = notificacion.imagenes.length
      ? ` y ${notificacion.imagenes.length === 1 ? 'la <b>imagen adjunta</b>' : `las <b>${notificacion.imagenes.length} imágenes adjuntas</b>`}`
      : '';

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">

          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">CREACION ORDEN DE SERVICIO ${ordenServicio.ordenServicioId.descripcionId}</h2>
          </div>

          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se ha creado una orden de servicio para ${descripcionEntidad}. <br><br>
              Por favor, revise el <b>PDF adjunto</b>${textoImagenes} para más detalles de la orden de servicio.
            </p>${bloqueMensaje}
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): creacion orden de servicio ${ordenServicio.ordenServicioId.descripcionId}`;

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicio);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicio.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
        ...notificacion.imagenes.map((imagen, i) => ({
          filename: imagen.originalname || `imagen-${i + 1}.jpg`,
          content: imagen.buffer,
          contentType: imagen.mimetype,
        })),
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`No se pudo enviar el correo de creación a ${emails.join(', ')}; la orden NO se guardó. Revise que los correos estén bien escritos e intente de nuevo`);
    }

  }

  async findAll(paginationDto: PaginationDto) {

    if (paginationDto.pagination === PaginationOption.TRUE) {

      // Si la variable limit no se envia, entonces se tomara el valor de defaultLimit
      const { limit = this.defaultLimit, offset = 0 } = paginationDto;

      // Se hace la consulta de manera paginada
      const [ordenesServicio, total] = await this.ordenServicioRepository.findAndCount({
        take: limit,
        skip: offset,
        order: {
          idOrdenServicio: 'DESC'
        }
      });

      return {
        data: ordenesServicio,
        pagination: {
          total,
          limit,
          offset,
          page: Math.floor(offset / limit) + 1,
          totalPages: Math.ceil(total / limit),
          hasNextPage: offset + limit < total,
          hasPreviousPage: offset > 0,
        }
      };

    }

    const ordenesServicio = await this.ordenServicioRepository.find({
      order: {
        idOrdenServicio: 'DESC'
      }
    });

    return {
      data: ordenesServicio,
      pagination: {
        total: ordenesServicio.length,
        limit: ordenesServicio.length,
        offset: 0,
        page: 1,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      }
    };

  }

  // FILTRAR ORDENES DE SERVICIO POR COLUMNA
  async findFiltered(
    filterOrdenServicioDto: FilterOrdenServicioDto
  ) {
    
    const {
      column,
      query,
      limit = this.defaultLimit,
      offset = 0,
    } = filterOrdenServicioDto;
  
    const columnMap: Record<OrdenServicioFilterColumn, string> = {
      [OrdenServicioFilterColumn.NUMERO_ORDEN]: 'ordenServicioId.descripcionId',
      [OrdenServicioFilterColumn.LOCACION]: 'locacion.nombre',
      [OrdenServicioFilterColumn.CLIENTE]: 'cliente.nombre',
      [OrdenServicioFilterColumn.ESTADO]: 'estadoOrdenServicio.nombre',
    };

    const dbColumn = columnMap[column];

    if (!dbColumn) {
      throw new BadRequestException('Columna de filtro no permitida');
    }

    const qb = this.ordenServicioRepository
      .createQueryBuilder('orden')
      .leftJoinAndSelect('orden.ordenServicioId', 'ordenServicioId')
      .leftJoinAndSelect('orden.idUsuarioCreacion', 'usuarioCreacion')
      .leftJoinAndSelect('orden.idEstadoOrdenServicio', 'estadoOrdenServicio')
      .leftJoinAndSelect('orden.idLocacion', 'locacion')
      .leftJoinAndSelect('locacion.idCliente', 'cliente')
      .leftJoinAndSelect('orden.idCliente', 'clienteDirecto')
      .leftJoinAndSelect('orden.idCiudad', 'ciudadOrden')
      .leftJoinAndSelect('orden.detalles', 'detalles')
      .leftJoinAndSelect('detalles.idTarifa', 'tarifa')
      .leftJoinAndSelect('tarifa.idServicio', 'servicio')
      .orderBy('orden.idOrdenServicio', 'DESC');

    // EL FILTRO POR CLIENTE DEBE BUSCAR TANTO EN EL CLIENTE DE LA LOCACION (ordenes de vigilancia y escolta) COMO EN EL
    // CLIENTE ASIGNADO DIRECTAMENTE A LA ORDEN (ordenes de monitoreo de alarmas)
    if (column === OrdenServicioFilterColumn.CLIENTE) {
      qb.where('(cliente.nombre LIKE :query OR clienteDirecto.nombre LIKE :query)', { query: `%${query}%` });
    } else {
      qb.where(`${dbColumn} LIKE :query`, { query: `%${query}%` });
    }
  
    if (filterOrdenServicioDto.pagination === PaginationOption.TRUE) {
      qb.take(limit).skip(offset);

      const [ordenesServicio, total] = await qb.getManyAndCount();

      return {
        data: ordenesServicio,
        pagination: {
          total,
          limit,
          offset,
          page: Math.floor(offset / limit) + 1,
          totalPages: Math.ceil(total / limit),
          hasNextPage: offset + limit < total,
          hasPreviousPage: offset > 0,
        },
      };
    }
  
    const ordenesServicio = await qb.getMany();

    return {
      data: ordenesServicio,
      pagination: {
        total: ordenesServicio.length,
        limit: ordenesServicio.length,
        offset: 0,
        page: 1,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      }
    }

  }

  async findOne(id: number) {

    const ordenServicio = await this.ordenServicioRepository.findOneBy({ idOrdenServicio: id });

    if (!ordenServicio) throw new NotFoundException(`Orden de servicio con id "${id}" no se ha encontrado`);

    return ordenServicio;

  }

  // manager: para leer dentro de una transaccion sin confirmar (ver create)
  async findOneOrdenRelations(id: number, manager?: EntityManager) {

    const repositorio = manager ? manager.getRepository(OrdenServicio) : this.ordenServicioRepository;

    const ordenServicio = await repositorio.findOne({
      where: { idOrdenServicio: id },
      relations: {
        ordenServicioId: true,
        idUsuarioCreacion: true,
        idEstadoOrdenServicio: true,
        detalles: {
          idTarifa: {
            idServicio: true
          },
        },
        idLocacion: {
          correos: true,
          idCliente: {
            idTipoCliente: true
          },
          idCiudad: true,
        },
        idCliente: {
          idTipoCliente: true
        },
      },
    });

    if (!ordenServicio)
      throw new NotFoundException(`Orden de servicio con id "${id}" no se ha encontrado`);

    return ordenServicio;
  }

  async validacionFechas(validarFechasOrdenDto: ValidarFechasOrdenServicioDto) {

    const { fechaInicio, fechaFin } = validarFechasOrdenDto;

    //! VALIDACION FECHAS

    // FECHA INICIO ORDEN SERVICIO

    const fechaInicioSplit = fechaInicio.toISOString().split('T')[0];

    const [añoInicio, mesInicio, diaInicio] = fechaInicioSplit.split('-').map(Number);

    const fechaInicioOrden = new Date(añoInicio, mesInicio - 1, diaInicio);

    // FECHA FIN ORDEN SERVICIO

    let fechaFinOrden = fechaFin != null ? new Date(fechaFin) : null;

    // Validar que las fechas sean lógicamente correcto
    if (fechaFin != null) {

      // FECHA FIN ORDEN SERVICIO

      const fechaFinSplit = fechaFin.toISOString().split('T')[0];

      const [añoFin, mesFin, diaFin] = fechaFinSplit.split('-').map(Number);

      fechaFinOrden = new Date(añoFin, mesFin - 1, diaFin);

      if (fechaInicioOrden > fechaFinOrden) {

        throw new BadRequestException('La fecha de fin debe ser posterior a la fecha de inicio');

      }

    }

  }

  // VALIDA QUE LAS HORAS SELECCIONADAS PARA UN SERVICIO DEL CATALOGO COINCIDAN CON SU DURACION CONFIGURADA.
  // A LA MEDIDA: las horas solo se usan para calcular el precio (/obtener-precio), no hay un servicio del catalogo
  // contra el cual validar su duracion, por lo que no aplica ninguna validacion.
  // CATALOGO: Monitoreo de alarmas (mensual, 24 horas fijas) y los demas servicios de 24 horas que no son de
  // Vigilancia y escolta no eligen horario, no aplica validar horas. Los de 8 y 12 horas y los de 24 horas de
  // Vigilancia y escolta se cobran proporcional a las horas elegidas (ver esServicioProporcionalPorHoras). Cualquier
  // otra duracion fija debe coincidir exactamente. Las horas pueden incluir medias horas (ej: 06:30:00).
  async validacionHorarios(validarHorarioServicioDto: ValidarHorarioServicioDto) {

    const { origenServicio, idTarifa, horaInicio, horaFin } = validarHorarioServicioDto;

    if (origenServicio === OrigenServicioEnum.A_MEDIDA) {
      return;
    }

    const patron = this.construirPatronDias(validarHorarioServicioDto);

    if (!this.patronTieneAlMenosUnDia(patron)) {
      throw new BadRequestException('Debe seleccionar al menos un dia de la semana en que se presta el servicio');
    }

    const tarifa = await this.tarifasService.findOne(idTarifa);

    const servicio = tarifa.idServicio;

    // SERVICIOS DE 8 Y 12 HORAS Y DE 24 HORAS DE VIGILANCIA (turno o mensual): la tarifa representa el valor de esas horas,
    // no una duracion obligatoria. Se puede contratar cualquier duracion entre 1 y 24 horas (ej: 4h, 14h, 22.5h), y se
    // cobra proporcional a las horas elegidas sobre las horas fijas de la tarifa (ver calcularPrecioCatalogo)
    if (this.esServicioProporcionalPorHoras(servicio)) {

      const duracionSeleccionada = await this.calcularDuracionHorasProporcional(horaInicio, horaFin);

      if (duracionSeleccionada < 1 || duracionSeleccionada > 24) {

        throw new BadRequestException('La duracion del servicio debe ser minimo 1 hora y maximo 24 horas');

      }

      return;

    }

    if (servicio.idTipoServicio.nombre === TipoServicioInterface.MONITOREO_ALARMAS || servicio.horasFijas === 24) {
      return;
    }

    const duracionServicio = await this.calcularDuracionServicio(horaInicio, horaFin);

    if (duracionServicio !== servicio.horasFijas) {

      throw new BadRequestException(`La duracion del servicio debe ser de ${servicio.horasFijas} horas`);

    }

  }

  async calcularDuracionServicio(horaInicio: string, horaFin: string) {

    // Convertir a minutos totales
    function horaAMinutos(hora: string): number {
      const [h, m, s] = hora.split(':').map(Number);
      return h * 60 + m + s / 60;
    }

    let minutosInicio = horaAMinutos(horaInicio);
    let minutosFin = horaAMinutos(horaFin);

    // Si la hora de fin es menor, cruza medianoche
    if (minutosFin < minutosInicio) {
      minutosFin += 24 * 60; // Agregar 24 horas
    }

    const duracionMinutos = minutosFin - minutosInicio;
    return duracionMinutos / 60; // Convertir a horas


  }

  // SERVICIOS QUE SE COBRAN PROPORCIONAL A LAS HORAS ELEGIDAS: los de 8 y 12 horas (cualquier tipo) y
  // los de 24 horas de Vigilancia y escolta por turno o mensual (ej: un cliente con tarifa de 24 horas al que solo se
  // le prestan 22). Los de 24 horas de Monitoreo de alarmas y los "por servicio" (recogida de dinero) siguen sin horario
  private esServicioProporcionalPorHoras(servicio: Servicio): boolean {

    // 8 y 12 horas: se puede contratar cualquier duracion (ej: 7 horas con tarifa de 8 = 7/8 del valor)
    if (servicio.horasFijas === 8 || servicio.horasFijas === 12) return true;

    return servicio.horasFijas === 24
      && servicio.idTipoServicio.nombre === TipoServicioInterface.VIGILANCIA_Y_ESCOLTA
      && servicio.idTipoTarifa.nombre !== TipoTarifaInterface.SERVICIO;

  }

  // DURACION ELEGIDA PARA UN SERVICIO PROPORCIONAL POR HORAS. Igual que calcularDuracionServicio, pero si la hora de
  // inicio y fin son iguales (ej: 06:00:00 a 06:00:00) se toma como un turno de 24 horas y no como 0 horas
  private async calcularDuracionHorasProporcional(horaInicio: string, horaFin: string) {

    const duracion = await this.calcularDuracionServicio(horaInicio, horaFin);

    return duracion === 0 ? 24 : duracion;

  }

  // CALCULA EL PRECIO DE UNA ORDEN DE SERVICIO (CATALOGO O A LA MEDIDA).
  // Retorna los totales de la orden y ademas, en "servicios", el desglose para persistir en OrdenServicioDetalle
  async obtenerPrecio(precioOrdenDto: PrecioOrdenDto) {

    const { origenServicio, fechaInicio, fechaFin } = precioOrdenDto;

    if (!fechaFin) {

      const mensajeIndefinida = 'La orden de servicio es indefinida, el precio se calculara al momento de hacer la liquidacion o al finalizar el servicio';

      return {
        message: mensajeIndefinida,
        precio: null,
        costosDirectos: null,
        seguroVida: null,
        costosDirectosSeguroVida: null,
        aui: null,
        precioAntesIva: null,
        iva: null,
        servicios: origenServicio === OrigenServicioEnum.CATALOGO
          ? precioOrdenDto.servicios.map(item => ({
            idTarifa: item.idTarifa,
            horaInicio: item.horaInicio,
            horaFin: item.horaFin,
            cantidadHoras: null,
            cantidad: item.cantidad ?? 1,
            message: mensajeIndefinida,
            costosDirectos: null,
            seguroVida: null,
            costosDirectosSeguroVida: null,
            aui: null,
            precioAntesIva: null,
            iva: null,
            precio: null,
          }))
          : [],
      };

    }

    // FECHAS NORMALIZADAS (sin horas, para poder operar solo con dias)
    const fechaInicioOrden = this.normalizarFecha(fechaInicio);
    const fechaFinOrden = this.normalizarFecha(fechaFin);

    const detalles = origenServicio === OrigenServicioEnum.CATALOGO
      ? await this.calcularPrecioCatalogo(precioOrdenDto.servicios, fechaInicioOrden, fechaFinOrden)
      : await this.calcularPrecioAMedida(precioOrdenDto.horaInicio, fechaInicioOrden, precioOrdenDto.horaFin, fechaFinOrden);

    // TOTALES DE LA ORDEN: se suman los valores YA CALCULADOS (costosDirectos, seguroVida, aui) de cada fila del
    // desglose, y se calcula el iva/precioTotal una sola vez sobre el total, para no arrastrar errores de redondeo
    const baseTotales = detalles.reduce((acumulado, detalle) => ({
      costosDirectos: acumulado.costosDirectos + detalle.costosDirectos,
      seguroVida: acumulado.seguroVida + detalle.seguroVida,
      aui: acumulado.aui + detalle.aui,
    }), { costosDirectos: 0, seguroVida: 0, aui: 0 });

    const totalesOrden = this.calcularTotalesOrden(baseTotales.costosDirectos, baseTotales.seguroVida, baseTotales.aui);

    return {
      message: `Precio calculado para ${detalles.length} fila(s) del desglose`,
      precio: totalesOrden.precioTotal,
      costosDirectos: totalesOrden.costosDirectos,
      seguroVida: totalesOrden.seguroVida,
      costosDirectosSeguroVida: totalesOrden.costosDirectosSeguroVida,
      aui: totalesOrden.aui,
      precioAntesIva: totalesOrden.precioAntesIva,
      iva: totalesOrden.iva,
      servicios: detalles,
    };

  }

  // CONSTRUYE EL PATRON DE DIAS DE SEMANA DE UN SERVICIO A PARTIR DE LO QUE ENVIE EL FRONT (idTarifa/horaInicio/horaFin
  // + los 7 dias + incluyeFestivos). LOS CAMPOS QUE NO SE ENVIEN QUEDAN EN true (equivale a "todos los dias")
  private construirPatronDias(datos: {
    lunes?: boolean; martes?: boolean; miercoles?: boolean; jueves?: boolean;
    viernes?: boolean; sabado?: boolean; domingo?: boolean; incluyeFestivos?: boolean;
  }): PatronDiasSemana {

    return {
      lunes: datos.lunes ?? true,
      martes: datos.martes ?? true,
      miercoles: datos.miercoles ?? true,
      jueves: datos.jueves ?? true,
      viernes: datos.viernes ?? true,
      sabado: datos.sabado ?? true,
      domingo: datos.domingo ?? true,
      incluyeFestivos: datos.incluyeFestivos ?? true,
    };

  }

  private patronTieneAlMenosUnDia(patron: PatronDiasSemana): boolean {

    return patron.lunes || patron.martes || patron.miercoles || patron.jueves || patron.viernes || patron.sabado || patron.domingo;

  }

  private esPatronTodosLosDias(patron: PatronDiasSemana): boolean {

    return patron.lunes && patron.martes && patron.miercoles && patron.jueves && patron.viernes && patron.sabado && patron.domingo;

  }

  // CUENTA CUANTOS DIAS DE [fechaInicio, fechaFin] CUMPLEN EL PATRON DE DIAS DE SEMANA DE UN SERVICIO.
  // SI TODOS LOS DIAS ESTAN MARCADOS, SE USA EL CONTEO PLANO DE FECHAS (SIN CONSULTAR FESTIVOS, YA QUE EN ESE CASO
  // CUALQUIER DIA CUENTA). SI NO, SE RECORRE DIA POR DIA: CUENTA SI SU DIA DE SEMANA ESTA MARCADO, O SI ES FESTIVO
  // Y incluyeFestivos ESTA ACTIVO (independiente de que dia de la semana sea ese festivo)
  private async contarDiasSegunPatron(fechaInicio: Date, fechaFin: Date, patron: PatronDiasSemana): Promise<number> {

    if (this.esPatronTodosLosDias(patron)) {
      return this.calcularDuracionServicioDias(new Date(fechaInicio), new Date(fechaFin));
    }

    // getDay(): 0 = domingo, 1 = lunes, ..., 6 = sabado
    const diasSemanaMarcados = [patron.domingo, patron.lunes, patron.martes, patron.miercoles, patron.jueves, patron.viernes, patron.sabado];

    let cantidad = 0;
    const fechaIter = new Date(fechaInicio);

    while (fechaIter <= fechaFin) {

      const aplica = diasSemanaMarcados[fechaIter.getDay()] || (patron.incluyeFestivos && await this.festivosService.esFestivo(fechaIter));

      if (aplica) cantidad++;

      fechaIter.setDate(fechaIter.getDate() + 1);

    }

    return cantidad;

  }

  // CALCULA EL PRECIO DE CADA SERVICIO DEL CATALOGO SELECCIONADO PARA LA ORDEN (cada uno ya tiene su propia tarifa)
  private async calcularPrecioCatalogo(
    items: PrecioOrdenServicioItemDto[],
    fechaInicioOrden: Date,
    fechaFinOrden: Date,
  ) {

    const detalles: {
      idTarifa: number; horaInicio: string; horaFin: string; cantidadHoras: number | null; fecha: Date | null; message: string;
      cantidad: number;
      costosDirectos: number; seguroVida: number; costosDirectosSeguroVida: number; aui: number;
      precioAntesIva: number; iva: number; precio: number;
    }[] = [];

    for (const item of items) {

      const tarifa = await this.tarifasService.findOne(item.idTarifa);

      const servicio = tarifa.idServicio;
      const tipoServicioNombre = servicio.idTipoServicio.nombre;
      const tipoTarifaNombre = servicio.idTipoTarifa.nombre;

      // PATRON DE DIAS DE SEMANA DE ESTE SERVICIO EN ESTA ORDEN (por defecto "todos los dias" si no se envia)
      const patron = this.construirPatronDias(item);
      const todosLosDias = this.esPatronTodosLosDias(patron);

      // SERVICIOS DE 8 Y 12 HORAS Y DE 24 HORAS DE VIGILANCIA (turno o mensual): se puede contratar cualquier duracion
      // (minimo 1, maximo 24 horas, ver validacionHorarios), y se cobra proporcional a las horas elegidas sobre las
      // horas fijas de la tarifa (ej: 7h = 7/8, 4h = 4/12, 14h = 14/12, 22.5h = 22.5/24). El seguro de vida NO se prorratea por
      // hora, se sigue cobrando como dia completo sin importar cuantas horas se elijan
      const duracionSeleccionada = this.esServicioProporcionalPorHoras(servicio)
        ? await this.calcularDuracionHorasProporcional(item.horaInicio, item.horaFin)
        : null;

      const factorHoras = duracionSeleccionada != null ? duracionSeleccionada / servicio.horasFijas : 1;

      let desglose: ReturnType<OrdenServicioService['calcularTotalesTarifa']>;
      let mensaje: string;

      // MONITOREO DE ALARMAS: SIEMPRE MENSUAL, NO COBRA SEGURO DE VIDA
      if (tipoServicioNombre === TipoServicioInterface.MONITOREO_ALARMAS) {

        if (todosLosDias && this.esMesExacto(fechaInicioOrden, fechaFinOrden)) {

          desglose = this.tomarTotalesDeTarifa(tarifa);
          mensaje = 'Monitoreo de alarmas, es un mes exacto, se cobra la tarifa mensual completa';

        } else {

          const costosDirectos = await this.prorratearValorMensual(Number(tarifa.costosDirectos), fechaInicioOrden, fechaFinOrden, patron);
          const diasAplicables = await this.contarDiasSegunPatron(fechaInicioOrden, fechaFinOrden, patron);

          desglose = this.calcularTotalesTarifa(costosDirectos, 0, 0.10);
          mensaje = `Monitoreo de alarmas, ${diasAplicables} dia(s) segun el patron de dias seleccionado, proporcional a la tarifa mensual (no cobra seguro de vida)`;

        }

      }

      // POR SERVICIO (recogida de dinero): costos directos * dias, seguro de vida TOTAL MENSUAL (sin dividir entre 30) * dias, aui flat 10%
      else if (tipoTarifaNombre === TipoTarifaInterface.SERVICIO) {

        const diasAplicables = await this.contarDiasSegunPatron(fechaInicioOrden, fechaFinOrden, patron);

        const costosDirectos = Number(tarifa.costosDirectos) * diasAplicables;

        const seguroVidaMensual = await this.obtenerSeguroVidaMensualPeriodo(tarifa.idPeriodo.idPeriodo);
        const seguroVida = seguroVidaMensual * diasAplicables;

        desglose = this.calcularTotalesTarifa(costosDirectos, seguroVida, 0.10);
        mensaje = `Por servicio, ${diasAplicables} dia(s) segun el patron de dias seleccionado`;

      }

      // POR TURNO: costos directos * dias (proporcional a las horas elegidas si el turno es de 12h y no se pidieron
      // las 12), seguro de vida (mensual, de tarifa_hora) / 30 * dias SIN prorratear por hora, aui flat 10%
      else if (tipoTarifaNombre === TipoTarifaInterface.TURNO) {

        const diasAplicables = await this.contarDiasSegunPatron(fechaInicioOrden, fechaFinOrden, patron);

        const costosDirectos = Number(tarifa.costosDirectos) * factorHoras * diasAplicables;

        const seguroVidaMensual = await this.obtenerSeguroVidaMensualPeriodo(tarifa.idPeriodo.idPeriodo);
        const seguroVida = Math.ceil(seguroVidaMensual / 30) * diasAplicables;

        desglose = this.calcularTotalesTarifa(costosDirectos, seguroVida, 0.10);
        mensaje = factorHoras !== 1
          ? `Por turno, ${diasAplicables} dia(s), ${duracionSeleccionada} horas sobre la tarifa de ${servicio.horasFijas} horas (proporcional)`
          : `Por turno, ${diasAplicables} dia(s) segun el patron de dias seleccionado`;

      }

      // MENSUAL: si es un mes exacto, aplican todos los dias Y se pidieron exactamente las 12 horas de la tarifa, se
      // cobra la tarifa completa; sino se prorratea por dias (y por horas, si la tarifa es de 12h y se pidieron mas o
      // menos de 12).
      // AUI 10% armado / 8% sin armado
      else if (tipoTarifaNombre === TipoTarifaInterface.MES) {

        if (factorHoras === 1 && todosLosDias && this.esMesExacto(fechaInicioOrden, fechaFinOrden)) {

          desglose = this.tomarTotalesDeTarifa(tarifa);
          mensaje = 'Es un mes exacto, se cobra la tarifa mensual completa';

        } else {

          const costosDirectos = (await this.prorratearValorMensual(Number(tarifa.costosDirectos), fechaInicioOrden, fechaFinOrden, patron)) * factorHoras;

          const seguroVidaMensual = await this.obtenerSeguroVidaMensualPeriodo(tarifa.idPeriodo.idPeriodo);
          const seguroVida = await this.prorratearValorMensual(seguroVidaMensual, fechaInicioOrden, fechaFinOrden, patron);

          const porcentajeAui = servicio.armado ? 0.10 : 0.08;
          const diasAplicables = await this.contarDiasSegunPatron(fechaInicioOrden, fechaFinOrden, patron);

          mensaje = factorHoras !== 1
            ? `${diasAplicables} dia(s), ${duracionSeleccionada} horas sobre la tarifa de ${servicio.horasFijas} horas (proporcional), AUI ${servicio.armado ? '10% armado' : '8% sin armado'}`
            : `${diasAplicables} dia(s) segun el patron de dias seleccionado, proporcional a la tarifa mensual (AUI ${servicio.armado ? '10% armado' : '8% sin armado'})`;

          desglose = this.calcularTotalesTarifa(costosDirectos, seguroVida, porcentajeAui);

        }

      }

      else {

        throw new BadRequestException(`No se pudo determinar la forma de calculo del precio para la tarifa "${item.idTarifa}"`);

      }

      // CANTIDAD DE UNIDADES (solo Monitoreo de alarmas): el precio se calcula para una unidad y se multiplica, asi
      // la fila guarda el total de sus unidades y da exactamente lo mismo que N filas de una unidad sumadas
      const cantidad = item.cantidad ?? 1;

      if (cantidad > 1 && tipoServicioNombre !== TipoServicioInterface.MONITOREO_ALARMAS) {
        throw new BadRequestException('Solo los servicios de Monitoreo de alarmas pueden tener una cantidad mayor a 1; en Vigilancia y escolta cada unidad se agrega por separado');
      }

      const porCantidad = (valor: number) => Math.round(Number(valor) * cantidad * 100) / 100;

      detalles.push({
        idTarifa: tarifa.idTarifa,
        horaInicio: item.horaInicio,
        horaFin: item.horaFin,
        cantidadHoras: null,
        fecha: null,
        cantidad,
        message: cantidad > 1 ? `${mensaje} (x ${cantidad} unidades)` : mensaje,
        costosDirectos: porCantidad(desglose.costosDirectos),
        seguroVida: porCantidad(desglose.seguroVida),
        costosDirectosSeguroVida: porCantidad(desglose.costosDirectosSeguroVida),
        aui: porCantidad(desglose.aui),
        precioAntesIva: porCantidad(desglose.precioAntesIva),
        iva: porCantidad(desglose.iva),
        precio: porCantidad(desglose.precioTotal),
      });

    }

    return detalles;

  }

  // TOMA LOS TOTALES YA CALCULADOS Y GUARDADOS EN UNA TARIFA (usado cuando se cobra el mes/tarifa completa tal cual)
  private tomarTotalesDeTarifa(tarifa: Tarifa) {

    return {
      costosDirectos: Number(tarifa.costosDirectos),
      seguroVida: Number(tarifa.seguroVida),
      costosDirectosSeguroVida: Number(tarifa.costosDirectosSeguroVida),
      aui: Number(tarifa.aui),
      precioAntesIva: Number(tarifa.precioAntesIva),
      iva: Number(tarifa.iva),
      precioTotal: Number(tarifa.precioTotal),
    };

  }

  // CALCULA EL PRECIO DE UNA ORDEN A LA MEDIDA, DIA POR DIA: cada dia se separa en horas diurnas y nocturnas segun
  // el horario vigente (diurno/nocturno) y se calculan sus costos directos con el valor hora de la tarifa catalogo
  // de turno de 12 horas correspondiente (diurna/nocturna, ordinaria/dominical-festiva segun el dia). El seguro de
  // vida se cobra una unica vez por dia completo (no se divide entre las horas diurnas/nocturnas de ese dia). Cada
  // dia genera una fila del desglose asociada a la tarifa catalogo de "turno de 24 horas" (ordinaria o dominical
  // segun el dia), ya que esa es la que representa el dia completo (diurno + nocturno)
  private async calcularPrecioAMedida(
    horaInicio: string,
    fechaInicioOrden: Date,
    horaFin: string,
    fechaFinOrden: Date,
  ) {

    const periodoActivo = await this.periodosService.obtenerPeriodoActivo();

    if (!periodoActivo) {
      throw new BadRequestException('No hay un periodo activo de facturacion configurado para calcular el precio de esta orden');
    }

    const tipoHorarioVigente = await this.tipoHorarioService.findVigenteActual();

    const rangoDiurno = this.tipoHorarioService.obtenerRangoHorario(tipoHorarioVigente, TipoHorarioInterface.DIURNO);

    const minutosInicioDiurno = this.horaAMinutos(rangoDiurno.horaInicio);
    const minutosFinDiurno = this.horaAMinutos(rangoDiurno.horaFin);

    const seguroVidaMensual = await this.obtenerSeguroVidaMensualPeriodo(periodoActivo.idPeriodo);
    const seguroVidaDia = Math.ceil(seguroVidaMensual / 30);

    const detalles: {
      idTarifa: number; horaInicio: string; horaFin: string; cantidadHoras: number | null; fecha: Date | null; message: string;
      costosDirectos: number; seguroVida: number; costosDirectosSeguroVida: number; aui: number;
      precioAntesIva: number; iva: number; precio: number;
    }[] = [];

    const fechaIter = new Date(fechaInicioOrden);

    while (fechaIter <= fechaFinOrden) {

      const esPrimerDia = fechaIter.getTime() === fechaInicioOrden.getTime();
      const esUltimoDia = fechaIter.getTime() === fechaFinOrden.getTime();

      const minutosInicioVentana = esPrimerDia ? this.horaAMinutos(horaInicio) : 0;
      const minutosFinVentana = esUltimoDia ? this.horaAMinutos(horaFin) : 1440;

      if (minutosFinVentana > minutosInicioVentana) {

        const esDominicalDia = await this.esDiaDominicalOFestivo(fechaIter);

        // PARTIR LA VENTANA DEL DIA EN LOS PUNTOS DONDE CAMBIA DE DIURNO A NOCTURNO (O VICEVERSA)
        const limites = [0, minutosInicioDiurno, minutosFinDiurno, 1440]
          .filter(limite => limite > minutosInicioVentana && limite < minutosFinVentana);

        const puntos = [minutosInicioVentana, ...limites, minutosFinVentana];

        let horasDiurnas = 0;
        let horasNocturnas = 0;

        for (let i = 0; i < puntos.length - 1; i++) {

          const inicioSegmento = puntos[i];
          const finSegmento = puntos[i + 1];
          const horasSegmento = (finSegmento - inicioSegmento) / 60;

          if (horasSegmento <= 0) continue;

          // EL PUNTO MEDIO DEL SEGMENTO DETERMINA SI ES DIURNO O NOCTURNO
          const puntoMedio = (inicioSegmento + finSegmento) / 2;
          const esDiurno = puntoMedio >= minutosInicioDiurno && puntoMedio < minutosFinDiurno;

          if (esDiurno) horasDiurnas += horasSegmento;
          else horasNocturnas += horasSegmento;

        }

        const cantidadHoras = horasDiurnas + horasNocturnas;

        if (cantidadHoras > 0) {

          const valorHoraDiurno = horasDiurnas > 0
            ? Number((await this.tarifasService.findOneTurnoVigilanciaByPeriodo(periodoActivo.idPeriodo, 12, TipoHorarioInterface.DIURNO, esDominicalDia)).costosDirectos) / 12
            : 0;

          const valorHoraNocturno = horasNocturnas > 0
            ? Number((await this.tarifasService.findOneTurnoVigilanciaByPeriodo(periodoActivo.idPeriodo, 12, TipoHorarioInterface.NOCTURNO, esDominicalDia)).costosDirectos) / 12
            : 0;

          const costosDirectosDia = (horasDiurnas * valorHoraDiurno) + (horasNocturnas * valorHoraNocturno);

          const tarifa24h = await this.tarifasService.findOneTurnoVigilanciaByPeriodo(periodoActivo.idPeriodo, 24, TipoHorarioInterface.DIA_COMPLETO, esDominicalDia);

          const desglose = this.calcularTotalesTarifa(costosDirectosDia, seguroVidaDia, 0.10);

          detalles.push({
            idTarifa: tarifa24h.idTarifa,
            horaInicio: this.minutosAHora(minutosInicioVentana),
            horaFin: this.minutosAHora(minutosFinVentana),
            cantidadHoras: Math.round(cantidadHoras),
            fecha: new Date(fechaIter),
            message: `${this.formatearFecha(fechaIter)}: ${horasDiurnas}h diurnas + ${horasNocturnas}h nocturnas${esDominicalDia ? ' (dominical/festivo)' : ''}`,
            costosDirectos: desglose.costosDirectos,
            seguroVida: desglose.seguroVida,
            costosDirectosSeguroVida: desglose.costosDirectosSeguroVida,
            aui: desglose.aui,
            precioAntesIva: desglose.precioAntesIva,
            iva: desglose.iva,
            precio: desglose.precioTotal,
          });

        }

      }

      fechaIter.setDate(fechaIter.getDate() + 1);

    }

    return detalles;

  }

  // OBTIENE EL VALOR MENSUAL DEL SEGURO DE VIDA CONFIGURADO EN LAS TARIFAS POR HORA DE UN PERIODO
  private async obtenerSeguroVidaMensualPeriodo(idPeriodo: number): Promise<number> {

    const seguroVidaDescripcion = await this.tarifaHoraDescripcionService.findOneByName(TipoHoraDescripcionInterface.SEGURO_VIDA);

    const tarifaHora = await this.tarifaHoraService.findOneByPeriodoYDescripcion(idPeriodo, seguroVidaDescripcion.idTarifaHoraDescripcion);

    if (!tarifaHora || tarifaHora.precio == null) {
      throw new BadRequestException('No se ha configurado el valor del seguro de vida en las tarifas por hora de este periodo');
    }

    return Number(tarifaHora.precio);

  }

  // A PARTIR DE COSTOS DIRECTOS, SEGURO VIDA Y EL PORCENTAJE DE AUI QUE APLIQUE, CALCULA EL RESTO DE CAMPOS DE UNA
  // FILA DEL DESGLOSE. EL IVA DE ESTA TARIFA (POR HORA) ES DEL 1.9% (0.019).
  // TODOS LOS VALORES SE REDONDEAN HACIA ARRIBA AL SIGUIENTE NUMERO ENTERO
  private calcularTotalesTarifa(costosDirectos: number, seguroVida: number, porcentajeAui: number) {

    const costosDirectosSeguroVida = Math.ceil(costosDirectos + seguroVida);
    const aui = Math.ceil(costosDirectosSeguroVida * porcentajeAui);
    const precioAntesIva = costosDirectosSeguroVida + aui;
    const iva = Math.ceil(precioAntesIva * 0.019);
    const precioTotal = Math.ceil(precioAntesIva + iva);

    return {
      costosDirectos: Math.ceil(costosDirectos),
      seguroVida: Math.ceil(seguroVida),
      costosDirectosSeguroVida,
      aui,
      precioAntesIva,
      iva,
      precioTotal,
    };

  }

  // SUMA LOS VALORES BASE (costosDirectos, seguroVida, aui) YA CALCULADOS POR CADA FILA DEL DESGLOSE Y CALCULA
  // EL IVA/PRECIO TOTAL UNA SOLA VEZ SOBRE EL TOTAL DE LA ORDEN, PARA NO ARRASTRAR ERRORES DE REDONDEO POR FILA
  private calcularTotalesOrden(costosDirectos: number, seguroVida: number, aui: number) {

    const costosDirectosSeguroVida = costosDirectos + seguroVida;
    const precioAntesIva = costosDirectosSeguroVida + aui;
    const iva = Math.ceil(precioAntesIva * 0.019);
    const precioTotal = Math.ceil(precioAntesIva + iva);

    return { costosDirectos, seguroVida, costosDirectosSeguroVida, aui, precioAntesIva, iva, precioTotal };

  }

  // UNA FECHA ES DOMINICAL SI ES DOMINGO O SI ES UN DIA FESTIVO (API DE FESTIVOS)
  private async esDiaDominicalOFestivo(fecha: Date): Promise<boolean> {

    if (fecha.getDay() === 0) return true;

    return await this.festivosService.esFestivo(fecha);

  }

  // CONVIERTE UNA FECHA (ISO o Date) A UN Date NORMALIZADO A MEDIANOCHE, HORA LOCAL, SIN MUTAR EL ORIGINAL
  private normalizarFecha(fecha: Date): Date {

    const fechaSplit = fecha.toISOString().split('T')[0];

    const [año, mes, dia] = fechaSplit.split('-').map(Number);

    return new Date(año, mes - 1, dia);

  }

  // CONVIERTE UNA HORA EN FORMATO 'HH:mm:ss' A MINUTOS DESDE LA MEDIANOCHE
  private horaAMinutos(hora: string): number {

    const [hh, mm = '0', ss = '0'] = hora.split(':');

    return (Number(hh) * 60) + Number(mm) + Math.floor(Number(ss) / 60);

  }

  // CONVIERTE MINUTOS DESDE LA MEDIANOCHE A FORMATO 'HH:mm:ss' (1440 se muestra como '24:00:00', fin del dia)
  private minutosAHora(minutos: number): string {

    const totalMinutos = Math.round(minutos);
    const horas = Math.floor(totalMinutos / 60);
    const mins = totalMinutos % 60;

    return `${String(horas).padStart(2, '0')}:${String(mins).padStart(2, '0')}:00`;

  }

  // FORMATEA UNA FECHA A 'YYYY-MM-DD'
  private formatearFecha(fecha: Date): string {

    const año = fecha.getFullYear();
    const mes = String(fecha.getMonth() + 1).padStart(2, '0');
    const dia = String(fecha.getDate()).padStart(2, '0');

    return `${año}-${mes}-${dia}`;

  }

  // DETERMINA SI EL RANGO DE FECHAS ES UN "MES EXACTO" PARA EFECTOS DE COBRO MENSUAL:
  // unicamente el mes calendario completo (ej: todo enero: 1 ene -> 31 ene). Del 15 de enero al 15 de febrero
  // NO cuenta como mes exacto, aunque sean 30/31 dias de diferencia, debe empezar el dia 1 y terminar el ultimo dia del mes
  private esMesExacto(fechaInicio: Date, fechaFin: Date): boolean {

    if (fechaInicio.getDate() !== 1) {
      return false;
    }

    const ultimoDiaDelMes = new Date(fechaInicio.getFullYear(), fechaInicio.getMonth() + 1, 0).getDate();

    return (
      fechaFin.getFullYear() === fechaInicio.getFullYear() &&
      fechaFin.getMonth() === fechaInicio.getMonth() &&
      fechaFin.getDate() === ultimoDiaDelMes
    );

  }

  // PRORRATEA UN VALOR MENSUAL (costos directos o seguro de vida) A TRAVES DE UN RANGO DE FECHAS QUE PUEDE ABARCAR
  // VARIOS MESES, RESPETANDO EL PATRON DE DIAS DE SEMANA DEL SERVICIO: recorre mes por mes el rango
  // [fechaInicioOrden, fechaFinOrden].
  // SI EL PATRON ES "TODOS LOS DIAS": por cada mes que este COMPLETO dentro del rango (del dia 1 al ultimo dia de
  // ese mes) cobra el valor mensual completo; los meses parciales se cobran proporcional por dia (valorMensual/30 *
  // dias de ese tramo). Ej: 25 agosto -> 10 octubre = agosto parcial (7 dias) + septiembre completo (tarifa llena) +
  // octubre parcial (10 dias).
  // SI EL PATRON TIENE DIAS ESPECIFICOS (ej: "solo lunes"): no aplica el atajo de "mes completo" (un mes no tiene
  // una cantidad fija de lunes), asi que TODOS los meses se cobran proporcional, contando cuantos dias del patron
  // cayeron en cada mes (valorMensual/30 * esa cantidad)
  private async prorratearValorMensual(valorMensual: number, fechaInicioOrden: Date, fechaFinOrden: Date, patron: PatronDiasSemana): Promise<number> {

    const todosLosDias = this.esPatronTodosLosDias(patron);

    let total = 0;

    const mesIter = new Date(fechaInicioOrden.getFullYear(), fechaInicioOrden.getMonth(), 1);

    while (mesIter <= fechaFinOrden) {

      const primerDiaMes = new Date(mesIter.getFullYear(), mesIter.getMonth(), 1);
      const ultimoDiaMes = new Date(mesIter.getFullYear(), mesIter.getMonth() + 1, 0);

      const inicioTramo = fechaInicioOrden > primerDiaMes ? fechaInicioOrden : primerDiaMes;
      const finTramo = fechaFinOrden < ultimoDiaMes ? fechaFinOrden : ultimoDiaMes;

      const esMesCompleto = todosLosDias
        && inicioTramo.getTime() === primerDiaMes.getTime()
        && finTramo.getTime() === ultimoDiaMes.getTime();

      if (esMesCompleto) {

        total += valorMensual;

      } else {

        const diasTramo = await this.contarDiasSegunPatron(new Date(inicioTramo), new Date(finTramo), patron);
        total += (valorMensual / 30) * diasTramo;

      }

      mesIter.setMonth(mesIter.getMonth() + 1);

    }

    return total;

  }

  private calcularDuracionServicioDias(fechaInicio: Date, fechaFin: Date) {

    // Convertir a objetos Date si son strings
    const inicio = fechaInicio;
    const fin = fechaFin;

    // Resetear las horas para trabajar solo con fechas (sin horas)
    inicio.setHours(0, 0, 0, 0);
    fin.setHours(0, 0, 0, 0);

    // Calcular la diferencia en milisegundos
    const diferenciaMilisegundos = fin.getTime() - inicio.getTime();

    // Convertir a días
    const diasDiferencia = Math.floor(diferenciaMilisegundos / (1000 * 60 * 60 * 24));

    // La duración mínima es 1 día (mismo día = 1 día de servicio)
    return diasDiferencia + 1;

  }

  private parseHour(time: string): number {
    const [hh] = time.split(":").map(Number);
    return hh;
  }

  private getDuration(start: number, end: number): number {
    if (start === end) return 24; // Orden de 24 horas
    if (end > start) return end - start;
    return (24 - start) + end; // Horario nocturno
  }

  async validarAsignaciones(validarRangoHorarioPersonalOrdenDto: ValidarRangoHorarioPersonalOrdenDto) {

    const horaInicio = this.parseHour(validarRangoHorarioPersonalOrdenDto.horaInicio);
    const horaFin = this.parseHour(validarRangoHorarioPersonalOrdenDto.horaFin);
    const duracionServicio = this.getDuration(horaInicio, horaFin);

    let totalEmpleadoHoras = 0;

    if (validarRangoHorarioPersonalOrdenDto.personal.length === 0) {
      return {
        message: "No se asigno personal, no es necesario validar horarios"
      }
    }

    for (const emp of validarRangoHorarioPersonalOrdenDto.personal) {

      const horaInicioEmpleado = this.parseHour(emp.horaInicio);
      const horaFinEmpleado = this.parseHour(emp.horaFin);
      const duracionEmp = this.getDuration(horaInicioEmpleado, horaFinEmpleado);

      if (duracionServicio < 24) {

        if (horaInicioEmpleado == horaFinEmpleado) {
          throw new BadRequestException(`Hora inicio y fin de un empleado no puede ser la misma`);
        }

        // Validar que horario sea durante las horas del dia: hora inicio mayor a hora fin
        if (horaInicio < horaFin) {

          // Validar que el horario del empleado este dentro del rango de la orden de servicio
          if (!(horaInicioEmpleado >= horaInicio && horaFinEmpleado <= horaFin)) {
            throw new BadRequestException(`El horario del empleado debe estar dentro del rango de la orden de servicio`);
          }

        }
        else {

          // Validar que el horario del empleado este dentro del rango de la orden de servicio (turno nocturno) o pasa por la medianoche
          const inicioEnRango = horaInicioEmpleado >= horaInicio || horaInicioEmpleado < horaFin;

          const finEnRango = horaFinEmpleado <= horaFin || horaFinEmpleado > horaInicio;

          // Validar que el turno del empleado esté dentro del rango
          if (!(inicioEnRango && finEnRango)) {

            throw new BadRequestException(
              `El horario del empleado debe estar dentro del rango de la orden de servicio`
            );

          }

        }

      }

      totalEmpleadoHoras += duracionEmp;
    }


    // Validar que los empleados cubran la orden completa
    if (!(totalEmpleadoHoras === duracionServicio)) {
      throw new BadRequestException(`La duracion del horario de los empleados debe cubrir toda el tiempo de la orden`);
    }

    return {
      message: "validacion correcta"
    }

  }

  // ------ Helpers de horas (soporta HH:mm:ss, turnos nocturnos y 24h)
  private timeToMinutes(t: string): number {
    const [hh, mm = "0", ss = "0"] = t.split(":");
    return (+hh) * 60 + (+mm) + Math.floor((+ss) / 60);
  }

  /** Divide un rango horario en 1 o 2 segmentos [ini, fin) en minutos.
   *  - Normal: [a,b)
   *  - Nocturno (cruza medianoche): [a,1440) y [0,b)
   *  - 24h (a==b): [0,1440)
   */
  private toSegments(hInicio: string, hFin: string): Array<[number, number]> {
    const a = this.timeToMinutes(hInicio);
    const b = this.timeToMinutes(hFin);
    if (a === b) return [[0, 1440]];                  // 24 horas
    if (a < b) return [[a, b]];                       // turno normal
    return [[a, 1440], [0, b]];                       // turno nocturno
  }

  private rangesOverlap([a1, a2]: [number, number], [b1, b2]: [number, number]): boolean {
    // solapan si NO (a2 <= b1 o b2 <= a1)
    return !(a2 <= b1 || b2 <= a1);
  }

  /** Devuelve true si los horarios (daily) se solapan, considerando nocturnos y 24h */
  private horasSeSolapan(h1Ini: string, h1Fin: string, h2Ini: string, h2Fin: string): boolean {
    const A = this.toSegments(h1Ini, h1Fin);
    const B = this.toSegments(h2Ini, h2Fin);
    for (const segA of A) for (const segB of B) {
      if (this.rangesOverlap(segA, segB)) return true;
    }
    return false;
  }

  // FECHA "YYYY-MM-DD" DE UN VALOR DE FECHA. TypeORM devuelve las columnas "date" como texto "YYYY-MM-DD" (se toma
  // tal cual: un new Date() de ese texto es medianoche UTC y en hora de Colombia quedaria en el dia anterior); las
  // fechas que llegan del DTO ya vienen normalizadas a medianoche local (normalizarFecha)
  private fechaYMD(fecha: Date | string | null | undefined): string | null {

    if (fecha == null) return null;

    if (typeof fecha === 'string') return fecha.slice(0, 10);

    return this.formatearFecha(fecha);

  }

  // DIAS ENTRE DOS FECHAS "YYYY-MM-DD" (a - b). Ambas se interpretan como medianoche UTC, asi la resta es exacta
  private diasEntre(a: string, b: string): number {

    return Math.round((Date.parse(a) - Date.parse(b)) / (1000 * 60 * 60 * 24));

  }

  private nombreMesLiquidado(aniomes: string): string {

    const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

    return `${MESES[Number(aniomes.slice(4)) - 1]} ${aniomes.slice(0, 4)}`;

  }

  // MESES YA LIQUIDADOS DE UNA ORDEN (en cualquier grupo, aprobado o pendiente), del mas antiguo al mas reciente.
  // fechaFinMinima: la fecha de fin mas temprana que se le puede poner a la orden (el dia siguiente al ultimo dia del
  // ultimo mes liquidado), o null si la orden no tiene liquidaciones
  async findMesesLiquidados(idOrdenServicio: number) {

    const liquidaciones = await this.dataSource.getRepository(Liquidacione).find({
      where: { idOrdenServicio },
      relations: { grupo: true },
      order: { aniomes_liquidacion: 'ASC' },
    });

    const meses = liquidaciones.map(liquidacion => ({
      aniomes: liquidacion.aniomes_liquidacion,
      mes: this.nombreMesLiquidado(liquidacion.aniomes_liquidacion),
      idGrupoLiquidacion: liquidacion.idGrupoLiquidacion,
      descripcionGrupo: liquidacion.grupo?.descripcion ?? null,
      grupoAprobado: !!liquidacion.grupo?.estado,
    }));

    const ultimo = meses[meses.length - 1];

    let ultimoDiaLiquidado: string | null = null;
    let fechaFinMinima: string | null = null;

    if (ultimo) {
      const anio = Number(ultimo.aniomes.slice(0, 4));
      const mes = Number(ultimo.aniomes.slice(4));
      // Date.UTC(anio, mes, 0) = ultimo dia del mes "mes" (1-12); Date.UTC(anio, mes, 1) = primer dia del siguiente
      ultimoDiaLiquidado = new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
      fechaFinMinima = new Date(Date.UTC(anio, mes, 1)).toISOString().slice(0, 10);
    }

    return { meses, ultimoDiaLiquidado, fechaFinMinima };

  }

  // VALIDA SI UNA EDICION DE LA ORDEN (fechas y/o dias de la semana) ES VALIDA SEGUN SU ESTADO ACTUAL Y SUS
  // LIQUIDACIONES. La usan tanto updateValidarFechasOrdenServicio (precheck del front) como updateOrdenServicio (la
  // que realmente persiste), para que las reglas queden garantizadas por el backend.
  //
  // LA EDICION SOLO APLICA A LOS MESES QUE AUN NO SE HAN LIQUIDADO: lo ya liquidado queda tal cual (el valor, el
  // tramo de fechas y el horario/dias se copian en la liquidacion al liquidar). Para corregir un mes ya liquidado se
  // debe eliminar su grupo de liquidacion, editar la orden y volver a liquidar
  private async validarEdicionOrden(
    ordenServicio: OrdenServicio,
    cambio: {
      fechaInicioNueva: string;
      fechaFinNueva: string | null;
      cambioDias: boolean;
    },
  ) {

    const estadoActual = ordenServicio.idEstadoOrdenServicio.nombre;

    const fechaInicioAnterior = this.fechaYMD(ordenServicio.fechaInicio);
    const fechaFinAnterior = this.fechaYMD(ordenServicio.fechaFin);

    const cambioFechaInicio = cambio.fechaInicioNueva !== fechaInicioAnterior;
    const cambioFechaFin = cambio.fechaFinNueva !== fechaFinAnterior;

    if (!cambioFechaInicio && !cambioFechaFin && !cambio.cambioDias) {
      return { hayCambios: false };
    }

    // UNA ORDEN CANCELADA, ANULADA O TERMINADA NO SE PUEDE EDITAR. Para continuar un servicio terminado se crea una
    // nueva orden
    if (
      estadoActual == EstadoOrdenServicio.CANCELADA ||
      estadoActual == EstadoOrdenServicio.ANULADA ||
      estadoActual == EstadoOrdenServicio.TERMINADO
    ) {

      throw new BadRequestException(`La orden se encuentra en estado "${estadoActual}", no se puede modificar. Si el servicio continua, cree una nueva orden de servicio`);

    }

    // QUITAR LA FECHA DE FIN (volver indefinida una orden que no ha terminado): solo ordenes de catalogo. La orden pasa
    // a cobrarse mes a mes y deja de tener precio total. Las "a la medida" siempre requieren fecha de fin (igual que al crearlas)
    if (fechaFinAnterior != null && cambio.fechaFinNueva == null && ordenServicio.origenServicio !== OrigenServicioEnum.CATALOGO) {

      throw new BadRequestException('Una orden a la medida no puede ser indefinida, debe tener fecha de fin');

    }

    // LA FECHA DE INICIO SOLO SE PUEDE CAMBIAR SI LA ORDEN AUN NO HA INICIADO
    if (cambioFechaInicio && (estadoActual == EstadoOrdenServicio.INICIADO || estadoActual == EstadoOrdenServicio.POR_TERMINAR)) {

      throw new BadRequestException('La fecha de inicio solo se puede modificar si la orden aun no ha iniciado');

    }

    // VALIDACIONES CONTRA LO YA LIQUIDADO
    const { meses, ultimoDiaLiquidado } = await this.findMesesLiquidados(ordenServicio.idOrdenServicio);

    if (meses.length > 0) {

      const mesesTexto = meses.map(m => m.mes).join(', ');
      const ultimoMes = meses[meses.length - 1].mes;

      // La fecha de inicio define desde donde se cobro el primer mes liquidado: ya no se puede mover
      if (cambioFechaInicio) {

        throw new BadRequestException(`La orden ya tiene liquidaciones (${mesesTexto}), no se puede modificar la fecha de inicio. Si necesita corregirla, elimine los grupos de liquidacion de esos meses desde el historial y vuelva a liquidar`);

      }

      // Si la orden ya termina dentro de un mes liquidado, todo su tiempo ya se cobro: no queda nada por editar
      if (fechaFinAnterior != null && fechaFinAnterior <= ultimoDiaLiquidado) {

        throw new BadRequestException(`Todos los meses de esta orden ya fueron liquidados (${mesesTexto}), no se puede modificar. Si necesita corregirla, elimine el grupo de liquidacion de ${ultimoMes} desde el historial y vuelva a liquidar`);

      }

      // La nueva fecha de fin no puede caer dentro (ni antes) del ultimo mes ya liquidado: ese mes ya se cobro completo
      if (cambioFechaFin && cambio.fechaFinNueva != null && cambio.fechaFinNueva <= ultimoDiaLiquidado) {

        throw new BadRequestException(`La orden ya fue liquidada hasta ${ultimoMes}: la fecha de fin debe ser posterior al ${ultimoDiaLiquidado.split('-').reverse().join('/')}. Si necesita que termine en un mes ya liquidado, elimine el grupo de liquidacion de ese mes desde el historial y vuelva a liquidar`);

      }

    }

    // LA FECHA DE FIN DEBE SER IGUAL O POSTERIOR A LA DE INICIO (una orden de un solo dia es valida, igual que al crearla)
    if (cambio.fechaFinNueva != null && cambio.fechaFinNueva < cambio.fechaInicioNueva) {

      throw new BadRequestException('La fecha de fin no puede ser anterior a la fecha de inicio');

    }

    return { hayCambios: true };

  }

  // ESTADO EN QUE QUEDA LA ORDEN SEGUN SUS FECHAS, CON LAS MISMAS REGLAS DEL PROCESO AUTOMATICO DIARIO
  // (actualizarEstadosAutomaticamente): faltan mas de 2 dias para iniciar = PROGRAMADO, 1 o 2 dias = POR INICIAR,
  // ya inicio = INICIADO, faltan 1 o 2 dias para terminar = POR TERMINAR, el dia de fin o despues = TERMINADO
  private async calcularEstadoSegunFechas(fechaInicio: string, fechaFin: string | null): Promise<EstadoOrdenEntity> {

    // Fecha de hoy del servidor (hora local, igual que el proceso automatico)
    const hoy = this.formatearFecha(new Date());

    return this.estadoOrdenService.findOneByName(this.estadoSegunFechas(fechaInicio, fechaFin, hoy));

  }

  // REGLA UNICA DEL ESTADO DE UNA ORDEN SEGUN SUS FECHAS ("YYYY-MM-DD"). La usan la creacion, la edicion y el proceso
  // automatico diario, asi nunca se contradicen:
  // - el dia de fin o despues                      -> TERMINADO
  // - faltan mas de 2 dias para iniciar            -> PROGRAMADO
  // - faltan 1 o 2 dias para iniciar               -> POR INICIAR
  // - ya inicio y faltan 1 o 2 dias para terminar  -> POR TERMINAR
  // - ya inicio (resto)                            -> INICIADO
  private estadoSegunFechas(fechaInicio: string, fechaFin: string | null, hoy: string): EstadoOrdenServicio {

    const diasParaIniciar = this.diasEntre(fechaInicio, hoy);
    const diasParaTerminar = fechaFin != null ? this.diasEntre(fechaFin, hoy) : null;

    if (diasParaTerminar != null && diasParaTerminar <= 0) return EstadoOrdenServicio.TERMINADO;
    if (diasParaIniciar > 2) return EstadoOrdenServicio.PROGRAMADO;
    if (diasParaIniciar > 0) return EstadoOrdenServicio.POR_INICIAR;
    if (diasParaTerminar != null && diasParaTerminar <= 2) return EstadoOrdenServicio.POR_TERMINAR;
    return EstadoOrdenServicio.INICIADO;

  }

  // PRECHECK DEL FRONT ANTES DE EDITAR: valida el cambio (mismas reglas que updateOrdenServicio) y devuelve el
  // estado en que quedaria la orden
  async updateValidarFechasOrdenServicio(id: number, updateValidarFechaOrdenServicioDto: UpdateValidarFechaOrdenServicioDto) {

    const { fechaInicio, fechaFin, cambioDias } = updateValidarFechaOrdenServicioDto;

    const fechaInicioNueva = this.fechaYMD(this.normalizarFecha(fechaInicio));
    const fechaFinNueva = fechaFin ? this.fechaYMD(this.normalizarFecha(fechaFin)) : null;

    const ordenServicio = await this.findOne(id);

    const { hayCambios } = await this.validarEdicionOrden(ordenServicio, {
      fechaInicioNueva,
      fechaFinNueva,
      cambioDias: !!cambioDias,
    });

    if (!hayCambios) {
      return {
        message: 'No hay cambios respecto a lo que ya tiene la orden de servicio'
      }
    }

    const estado = await this.calcularEstadoSegunFechas(fechaInicioNueva, fechaFinNueva);

    return {
      message: `Estado Orden servicio luego de la actualizacion ${estado.nombre}`
    }

  }

  // EMPAREJA CADA SERVICIO ENVIADO EN LA EDICION (catalogo) CON SU FILA EXISTENTE DEL DESGLOSE DE LA ORDEN. Por
  // idOrdenServicioDetalle si se envia; si no, por posicion dentro de cada idTarifa (la orden puede tener varias
  // unidades del mismo servicio). No se pueden agregar ni quitar servicios al editar: deben ser exactamente los
  // mismos, con la misma cantidad de unidades de cada uno. Cada pareja trae el patron de dias resultante (los dias
  // que no se envian se conservan como estan en la fila)
  private emparejarServiciosConDetalles(detalles: OrdenServicioDetalle[], itemsDto: UpdateOrdenServicioDetalleDto[]) {

    const errorServicios = new BadRequestException('Debe enviar el horario de exactamente los mismos servicios (idTarifa), con la misma cantidad de unidades de cada uno, que ya tiene la orden; no se pueden agregar ni quitar servicios al actualizar');

    if (itemsDto.length !== detalles.length) throw errorServicios;

    const detallesOrdenados = [...detalles].sort((a, b) => a.idOrdenServicioDetalle - b.idOrdenServicioDetalle);
    const usados = new Set<number>();

    return itemsDto.map(item => {

      const detalle = item.idOrdenServicioDetalle != null
        ? detallesOrdenados.find(d => d.idOrdenServicioDetalle === item.idOrdenServicioDetalle)
        : detallesOrdenados.find(d => d.idTarifa.idTarifa === item.idTarifa && !usados.has(d.idOrdenServicioDetalle));

      if (!detalle || usados.has(detalle.idOrdenServicioDetalle) || detalle.idTarifa.idTarifa !== item.idTarifa) {
        throw errorServicios;
      }

      usados.add(detalle.idOrdenServicioDetalle);

      const patron = {} as PatronDiasSemana;
      for (const campo of CAMPOS_PATRON_DIAS) {
        patron[campo] = item[campo] ?? detalle[campo];
      }

      if (!this.patronTieneAlMenosUnDia(patron)) {
        throw new BadRequestException('Debe seleccionar al menos un dia de la semana en que se presta el servicio');
      }

      // CANTIDAD DE UNIDADES (solo monitoreo): si no se envia se conserva la que ya tiene la fila
      const cantidad = item.cantidad ?? detalle.cantidad ?? 1;

      if (cantidad !== 1 && detalle.idTarifa.idServicio?.idTipoServicio?.nombre !== TipoServicioInterface.MONITOREO_ALARMAS) {
        throw new BadRequestException('Solo los servicios de Monitoreo de alarmas pueden tener una cantidad mayor a 1; en Vigilancia y escolta cada unidad se agrega por separado');
      }

      // Un cambio de dias o de cantidad se trata igual: solo aplica a los meses aun no liquidados
      const cambioDias = CAMPOS_PATRON_DIAS.some(campo => patron[campo] !== detalle[campo])
        || cantidad !== (detalle.cantidad ?? 1);

      return { item, detalle, patron, cantidad, cambioDias };

    });

  }

  // ACTUALIZAR UNA ORDEN DE SERVICIO: LO QUE EL USUARIO PUEDE MODIFICAR EN UNA ORDEN YA CREADA SON LAS FECHAS
  // (fechaInicio/fechaFin) Y, EN ORDENES DE CATALOGO, LOS DIAS DE LA SEMANA DE CADA SERVICIO. Ver validarEdicionOrden
  // para las reglas (estado de la orden y meses ya liquidados): la edicion solo afecta los meses aun no liquidados.
  // SI NO HAY CAMBIOS RESPECTO A LO QUE YA TIENE LA ORDEN, NO SE HACE NADA
  async updateOrdenServicio(id: number, updateOrdenServicioDto: UpdateOrdenServicioDto) {

    const { fechaInicio, fechaFin, fechaActualizacion } = updateOrdenServicioDto;

    const fechaInicioOrden = this.normalizarFecha(fechaInicio);

    const fechaFinOrden = fechaFin ? this.normalizarFecha(fechaFin) : null;

    const fechaInicioNueva = this.fechaYMD(fechaInicioOrden);
    const fechaFinNueva = this.fechaYMD(fechaFinOrden);

    const fechaActualizacionOrden = this.normalizarFecha(fechaActualizacion);

    // OBTENER LA ORDEN CON SU DESGLOSE (detalles) ACTUAL
    const ordenServicio = await this.findOneOrdenRelations(id);

    const esCatalogo = ordenServicio.origenServicio === OrigenServicioEnum.CATALOGO;

    // CATALOGO: servicios enviados emparejados con su fila del desglose (con el patron de dias resultante)
    const itemsDto = esCatalogo ? (updateOrdenServicioDto.servicios ?? []) : [];
    const parejas = itemsDto.length > 0 ? this.emparejarServiciosConDetalles(ordenServicio.detalles, itemsDto) : [];

    const cambioDias = parejas.some(pareja => pareja.cambioDias);

    // VALIDAR QUE LA EDICION SEA VALIDA SEGUN EL ESTADO ACTUAL Y LAS LIQUIDACIONES DE LA ORDEN
    // (misma validacion de updateValidarFechasOrdenServicio, para que quede garantizada aunque no se haya llamado ese endpoint antes)
    const { hayCambios } = await this.validarEdicionOrden(ordenServicio, { fechaInicioNueva, fechaFinNueva, cambioDias });

    // SI NO HAY CAMBIOS, NO SE HACE NADA
    if (!hayCambios) {
      return ordenServicio;
    }

    // ESTADO EN QUE QUEDA LA ORDEN CON LAS NUEVAS FECHAS (mismas reglas del proceso automatico diario)
    const estadoOrdenServicio = await this.calcularEstadoSegunFechas(fechaInicioNueva, fechaFinNueva);

    const cambioEstadoOrden = ordenServicio.idEstadoOrdenServicio.idEstadoOrdenServicio != estadoOrdenServicio.idEstadoOrdenServicio;

    // Usar QueryRunner para transacción manual
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {

      // actualizar campos de la orden
      ordenServicio.fechaInicio = fechaInicioOrden;
      ordenServicio.fechaFin = fechaFinOrden;
      ordenServicio.fechaActualizacion = fechaActualizacionOrden;
      ordenServicio.idEstadoOrdenServicio = estadoOrdenServicio;

      let precioTotalCalculado = 0;

      if (fechaFinOrden == null) {

        // LA ORDEN QUEDA INDEFINIDA: TODOS LOS VALORES DE PRECIO DE CADA FILA DEL DESGLOSE QUEDAN EN NULL
        // (se cobra mes a mes al liquidar). Si se enviaron los servicios (catalogo), se guardan sus dias de la semana
        for (const detalleExistente of ordenServicio.detalles) {

          const pareja = parejas.find(p => p.detalle === detalleExistente);

          if (pareja) {
            Object.assign(detalleExistente, pareja.patron);
            detalleExistente.cantidad = pareja.cantidad;
          }

          detalleExistente.cantidadHoras = null;
          detalleExistente.costosDirectos = null;
          detalleExistente.seguroVida = null;
          detalleExistente.costosDirectosSeguroVida = null;
          detalleExistente.aui = null;
          detalleExistente.precioAntesIva = null;
          detalleExistente.iva = null;
          detalleExistente.precio = null;

          await queryRunner.manager.save(OrdenServicioDetalle, detalleExistente);

        }

      }

      else if (esCatalogo) {

        if (parejas.length === 0) {
          throw new BadRequestException('Debe enviar el horario (horaInicio, horaFin) de cada servicio de la orden para poder recalcular el precio');
        }

        // VALIDAR EL HORARIO DE CADA SERVICIO (misma validacion que al crear la orden)
        for (const { item, patron } of parejas) {
          await this.validacionHorarios({
            origenServicio: OrigenServicioEnum.CATALOGO,
            idTarifa: item.idTarifa,
            horaInicio: item.horaInicio,
            horaFin: item.horaFin,
            ...patron,
          });
        }

        // PRECIO DE CADA SERVICIO CON LAS NUEVAS FECHAS Y SU PATRON DE DIAS. calcularPrecioCatalogo devuelve los
        // resultados en el mismo orden en que se le envian, por eso se recorren en paralelo por indice
        const detallesCalculados = await this.calcularPrecioCatalogo(
          parejas.map(({ item, patron, cantidad }) => ({
            cantidad,
            idTarifa: item.idTarifa,
            horaInicio: item.horaInicio,
            horaFin: item.horaFin,
            ...patron,
          })),
          fechaInicioOrden,
          fechaFinOrden,
        );

        // ACTUALIZAR CADA FILA EXISTENTE, SIN BORRAR/RECREAR (para no perder su identidad/referencias)
        for (let i = 0; i < parejas.length; i++) {

          const detalleCalculado = detallesCalculados[i];
          const { detalle: detalleExistente, patron } = parejas[i];

          Object.assign(detalleExistente, patron);
          detalleExistente.cantidad = parejas[i].cantidad;
          detalleExistente.horaInicio = detalleCalculado.horaInicio;
          detalleExistente.horaFin = detalleCalculado.horaFin;
          detalleExistente.costosDirectos = detalleCalculado.costosDirectos;
          detalleExistente.seguroVida = detalleCalculado.seguroVida;
          detalleExistente.costosDirectosSeguroVida = detalleCalculado.costosDirectosSeguroVida;
          detalleExistente.aui = detalleCalculado.aui;
          detalleExistente.precioAntesIva = detalleCalculado.precioAntesIva;
          detalleExistente.iva = detalleCalculado.iva;
          detalleExistente.precio = detalleCalculado.precio;

          await queryRunner.manager.save(OrdenServicioDetalle, detalleExistente);

          precioTotalCalculado += detalleCalculado.precio;

        }

      }

      else {

        // A LA MEDIDA: EL DESGLOSE SE RECALCULA DESDE CERO (dia por dia), YA QUE LA CANTIDAD DE FILAS CAMBIA CON LAS FECHAS
        if (!updateOrdenServicioDto.horaInicio || !updateOrdenServicioDto.horaFin) {
          throw new BadRequestException('Debe enviar horaInicio y horaFin para poder recalcular el precio de esta orden a la medida');
        }

        await queryRunner.manager.delete(OrdenServicioDetalle, { idOrdenServicio: ordenServicio.idOrdenServicio });

        const detallesCalculados = await this.calcularPrecioAMedida(
          updateOrdenServicioDto.horaInicio,
          fechaInicioOrden,
          updateOrdenServicioDto.horaFin,
          fechaFinOrden,
        );

        for (const detalleCalculado of detallesCalculados) {

          const tarifa = await this.tarifasService.findOne(detalleCalculado.idTarifa);

          const nuevoDetalle = queryRunner.manager.create(OrdenServicioDetalle, {
            idOrdenServicio: ordenServicio,
            idTarifa: tarifa,
            horaInicio: detalleCalculado.horaInicio,
            horaFin: detalleCalculado.horaFin,
            cantidadHoras: detalleCalculado.cantidadHoras,
            fecha: detalleCalculado.fecha,
            costosDirectos: detalleCalculado.costosDirectos,
            seguroVida: detalleCalculado.seguroVida,
            costosDirectosSeguroVida: detalleCalculado.costosDirectosSeguroVida,
            aui: detalleCalculado.aui,
            precioAntesIva: detalleCalculado.precioAntesIva,
            iva: detalleCalculado.iva,
            precio: detalleCalculado.precio,
          });

          await queryRunner.manager.save(OrdenServicioDetalle, nuevoDetalle);

          precioTotalCalculado += detalleCalculado.precio;

        }

      }

      // EL PRECIO TOTAL DE LA ORDEN SE RECALCULA COMO LA SUMA DE LOS PRECIOS DE CADA FILA DEL DESGLOSE
      ordenServicio.precioTotal = fechaFinOrden != null ? Math.round(precioTotalCalculado) : null;

      const savedOrdenServicio = await queryRunner.manager.save(OrdenServicio, ordenServicio);

      await queryRunner.commitTransaction();

      if (cambioEstadoOrden) {

        // contactos que quieren aviso de este estado: los del puesto, o los del cliente si la orden va directo a el
        const emailsLocacion = await this.emailsContactosOrden(ordenServicio.idLocacion?.idLocacion, ordenServicio.idCliente?.idCliente, estadoOrdenServicio.idEstadoOrdenServicio);

        const emailsApp = await this.correoDefaultService.findAllByEstadoOrden(estadoOrdenServicio.nombre);

        const emails = [...emailsLocacion, ...emailsApp];

        await this.notificationUpdateEmail(
          savedOrdenServicio.idOrdenServicio,
          emails
        );

      }

      return savedOrdenServicio;

    } catch (error) {

      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }

      throw error;

    } finally {

      await queryRunner.release();

    }

  }

  // DESTINATARIOS QUE SE OFRECEN EN EL PASO FINAL DE CREAR UNA ORDEN (todos los asociados, esten suscritos a un
  // estado o no): contactos del puesto; contactos del cliente (el del puesto, o el de la orden si va directo al
  // cliente) sin repetir los del puesto; y correos de aplicacion con el estado "creacion orden de servicio" sin
  // repetir ninguno de los anteriores
  async findDestinatariosCreacion(idLocacion?: number, idCliente?: number) {

    if (!idLocacion && !idCliente) {
      throw new BadRequestException('Debe indicar el puesto (idLocacion) o el cliente (idCliente) de la orden');
    }

    const correoRepo = this.dataSource.getRepository(Correo);
    const destinatario = (c: Correo) => ({
      email: c.email.trim(),
      nombre: [c.nombre, c.apellido].filter(Boolean).join(' ').trim() || null,
    });

    let puesto: { email: string; nombre: string | null }[] = [];
    let idClienteContactos = idCliente;
    let enviarCorreosPuesto: boolean | null = null;

    if (idLocacion) {
      const locacion = await this.dataSource.getRepository(Locacion).findOne({
        where: { idLocacion },
        relations: { idCliente: true },
      });
      if (!locacion) throw new NotFoundException(`Locación con id "${idLocacion}" no encontrada`);
      idClienteContactos = locacion.idCliente?.idCliente;
      // Los contactos del puesto solo se ofrecen si el puesto y su cliente tienen activo el envio de correos
      enviarCorreosPuesto = Boolean(locacion.enviarCorreos && locacion.idCliente?.enviarCorreos);
      if (enviarCorreosPuesto) {
        const correosPuesto = await correoRepo.find({ where: { locacion: { idLocacion } }, order: { email: 'ASC' } });
        puesto = correosPuesto.map(destinatario);
      }
    }

    const clienteContactos = idClienteContactos
      ? await this.dataSource.getRepository(Cliente).findOne({ where: { idCliente: idClienteContactos } })
      : null;
    const enviarCorreosCliente = clienteContactos ? clienteContactos.enviarCorreos : null;

    const vistos = new Set(puesto.map((d) => d.email.toLowerCase()));
    const sinRepetir = <T extends { email: string }>(lista: T[]) =>
      lista.filter((d) => {
        const clave = d.email.trim().toLowerCase();
        if (!clave || vistos.has(clave)) return false;
        vistos.add(clave);
        return true;
      });

    const cliente = idClienteContactos && enviarCorreosCliente
      ? sinRepetir(
          (await correoRepo.find({ where: { cliente: { idCliente: idClienteContactos } }, order: { email: 'ASC' } }))
            .map(destinatario),
        )
      : [];

    const correosApp = await this.dataSource.getRepository(CorreoDefault).find({
      where: { estadosApp: { nombre: EstadoAppInterface.CREACION_ORDEN_SERVICIO } },
      order: { email: 'ASC' },
    });
    const aplicacion = sinRepetir(correosApp.map((c) => ({ email: c.email.trim(), nombre: c.descripcion || null })));

    return { puesto, cliente, aplicacion, enviarCorreosPuesto, enviarCorreosCliente };

  }

  // DESTINATARIOS DEL CORREO DE CREACION CUANDO NO SE ELIGEN EN EL PASO FINAL: contactos con el estado en que quedo
  // la orden y correos de aplicacion con el estado "creacion orden de servicio", sin repetidos
  private async destinatariosAutomaticosCreacion(
    idLocacion: number | null | undefined,
    idCliente: number | null | undefined,
    idEstadoOrden: number,
  ): Promise<string[]> {

    const emailsContactos = await this.emailsContactosOrden(idLocacion, idCliente, idEstadoOrden);
    const emailsApp = await this.correoDefaultService.findAllByEstadoApp(EstadoAppInterface.CREACION_ORDEN_SERVICIO);

    return [...new Set([...emailsContactos, ...emailsApp].map((e) => e?.trim().toLowerCase()).filter(Boolean))];

  }

  // EMAILS DE LOS CONTACTOS QUE QUIEREN AVISO DE UN ESTADO DE LA ORDEN: los del puesto si la orden es de un puesto, o
  // los del cliente si la orden va asignada directo al cliente (sin puesto). Sin contactos devuelve una lista vacia
  private async emailsContactosOrden(
    idLocacion: number | null | undefined,
    idCliente: number | null | undefined,
    idEstadoOrden: number,
  ): Promise<string[]> {

    if (idLocacion) return this.locacionService.getEmailsByLocacionAndEstado(idLocacion, idEstadoOrden);

    if (idCliente) return this.clientesService.getEmailsByClienteAndEstado(idCliente, idEstadoOrden);

    return [];

  }

  // ENVIAR CORREO PARA INFORMAR ACTUALIZACION DE ORDEN DE SERVICIO
  private async notificationUpdateEmail(
    idOrdenServicio: number,
    emails: string[]
  ) {

    const ordenServicio = await this.findOneOrdenRelations(idOrdenServicio);

    const descripcionEntidad = this.construirFraseEntidadOrden(ordenServicio);

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">

          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">MODIFICACION ORDEN DE SERVICIO ${ordenServicio.ordenServicioId.descripcionId}</h2>
          </div>

          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se ha modificado una orden de servicio para ${descripcionEntidad}. <br><br>
              Por favor, revise el <b>PDF adjunto</b> para más detalles de la orden de servicio.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): modificacion orden de servicio ${ordenServicio.ordenServicioId.descripcionId}`;

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicio);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicio.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`Error al enviar correo de notificacion a los emails ${emails.join(', ')}, revisar correos si estan bien escritos`);
    }

  }

  // ELIMINAR ORDEN DE LA BD
  async removeOrdenServicio(id: number) {

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 🔥 Traer orden con su OrdenServicioId
      const ordenServicio = await this.ordenServicioRepository.findOne({
        where: { idOrdenServicio: id },
        relations: ['ordenServicioId'],
      });

      if (!ordenServicio) {
        throw new NotFoundException(`Orden de servicio ${id} no encontrada`);
      }

      const ordenServicioData = await this.findOneOrdenRelations(id);

      const ordenServicioIdAnulada = await this.ordenServicioIdAnuladoRepository.findOne({
        where: {
          consecutivo: ordenServicio.ordenServicioId.consecutivo
        }
      });

      // 🔥 Primero eliminamos la OrdenServicio
      await queryRunner.manager.remove(ordenServicio);

      // 🔥 Luego eliminamos el ID asociado
      // if (ordenServicio.ordenServicioId) {
      //   await queryRunner.manager.remove(ordenServicio.ordenServicioId);
      // }

      if (ordenServicioIdAnulada) {
        await queryRunner.manager.remove(ordenServicioIdAnulada);
      }

      // envio de correos que se tengan registrados en la locacion
      const emails = await this.correoDefaultService.findAllByEstadoApp(EstadoAppInterface.ELIMINACION_ORDEN_SERVICIO);

      if (emails && emails.length > 0) {
        await this.notificationDeleteEmail(
          ordenServicioData,
          emails
        );
      }

      await queryRunner.commitTransaction();

      return { message: `Orden de servicio ${id} eliminada correctamente` };

    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      this.logger.error(error);

      if (error.errno == 1451) {
        throw new BadRequestException(
          `La orden de servicio no se puede eliminar porque está siendo usada en el sistema`,
        );
      }

      throw new InternalServerErrorException(`Error eliminando la orden`);
    } finally {
      await queryRunner.release();
    }
  }

  // ENVIAR CORREO PARA INFORMAR ELIMINACION DE ORDEN DE SERVICIO
  private async notificationDeleteEmail(
    ordenServicioData: OrdenServicio,
    emails: string[]
  ) {

    const descripcionEntidad = this.construirFraseEntidadOrden(ordenServicioData);

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">

          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">ELIMINACION ORDEN DE SERVICIO ${ordenServicioData.ordenServicioId.descripcionId}</h2>
          </div>

          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se ha eliminado una orden de servicio para ${descripcionEntidad}. <br><br>
              Por favor, revise el <b>PDF adjunto</b> para más detalles de la orden de servicio eliminada.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): eliminacion orden de servicio ${ordenServicioData.ordenServicioId.descripcionId}`;

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicioData);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicioData.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`Error al enviar correo de notificacion a los emails ${emails.join(', ')}, revisar correos si estan bien escritos`);
    }

  }

  async cancelarOrdenServicio(id: number) {

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {

      const ordenServicio = await this.findOneOrdenRelations(id);

      const estadoCancelada = await this.estadoOrdenService.findOneByName(EstadoOrdenServicio.CANCELADA);

      // SOLO SE PUEDE CANCELAR UNA ORDEN QUE YA ESTE EN CURSO (INICIADA O POR TERMINAR)
      // Cancelar antes (programada/por iniciar) no tiene sentido, y despues (terminada) ya no aplica
      const estadosPermitidosParaCancelar = [EstadoOrdenServicio.INICIADO, EstadoOrdenServicio.POR_TERMINAR];

      if (!estadosPermitidosParaCancelar.includes(ordenServicio.idEstadoOrdenServicio.nombre as EstadoOrdenServicio)) {

        throw new BadRequestException(`Solo se puede cancelar una orden de servicio que este en estado "iniciado" o "por terminar", la orden ${id} se encuentra en estado "${ordenServicio.idEstadoOrdenServicio.nombre}"`);

      }

      ordenServicio.idEstadoOrdenServicio = estadoCancelada;
      ordenServicio.fechaActualizacion = new Date();
      ordenServicio.fechaFin = new Date();

      await queryRunner.manager.save(OrdenServicio, ordenServicio);

      // contactos que quieren aviso de este estado: los del puesto, o los del cliente si la orden va directo a el
      const emailsLocacion = await this.emailsContactosOrden(ordenServicio.idLocacion?.idLocacion, ordenServicio.idCliente?.idCliente, estadoCancelada.idEstadoOrdenServicio);

      const emailsApp = await this.correoDefaultService.findAllByEstadoOrden(estadoCancelada.nombre);

      const emails = [...emailsLocacion, ...emailsApp];

      if (emails && emails.length > 0) {
        await this.notificationCanceladaEmail(
          ordenServicio,
          emails
        );
      }

      await queryRunner.commitTransaction();

      return { message: `Orden de servicio ${id} cancelada correctamente` };

    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }

      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }

      this.logger.error(error);

      throw new InternalServerErrorException(`Error cancelando la orden`);
    } finally {
      await queryRunner.release();
    }

  }

  // ENVIAR CORREO PARA INFORMAR CANCELACION DE ORDEN DE SERVICIO
  private async notificationCanceladaEmail(
    ordenServicioData: OrdenServicio,
    emails: string[]
  ) {

    const descripcionEntidad = this.construirFraseEntidadOrden(ordenServicioData);

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">

          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">CANCELACION ORDEN DE SERVICIO ${ordenServicioData.ordenServicioId.descripcionId}</h2>
          </div>

          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se ha cancelado una orden de servicio para ${descripcionEntidad}. <br><br>
              Por favor, revise el <b>PDF adjunto</b> para más detalles de la orden de servicio cancelada.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): cancelacion orden de servicio ${ordenServicioData.ordenServicioId.descripcionId}`;

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicioData);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicioData.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`Error al enviar correo de notificacion a los emails ${emails.join(', ')}, revisar correos si estan bien escritos`);
    }

  }

  async anularOrdenServicio(id: number) {

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {

      const ordenServicio = await this.findOneOrdenRelations(id);

      const estadoAnulada = await this.estadoOrdenService.findOneByName(EstadoOrdenServicio.ANULADA);

      if (ordenServicio.idEstadoOrdenServicio.idEstadoOrdenServicio === estadoAnulada.idEstadoOrdenServicio) {

        throw new BadRequestException(`La orden de servicio ${id} ya se encuentra anulada`);

      }

      // =========================================================
      // CAMBIAR ESTADO ORDEN
      // =========================================================
      ordenServicio.idEstadoOrdenServicio = estadoAnulada;

      await queryRunner.manager.save(OrdenServicio, ordenServicio);

      // =========================================================
      // MARCAR ID COMO ANULADO
      // =========================================================
      ordenServicio.ordenServicioId.anulado = true;

      await queryRunner.manager.save(
        OrdenServicioId,
        ordenServicio.ordenServicioId
      );

      // =========================================================
      // CREAR REGISTRO EN TABLA DE ANULADOS
      // =========================================================
      const ordenServicioIdAnulado =
        this.ordenServicioIdAnuladoRepository.create({
          descripcionId: ordenServicio.ordenServicioId.descripcionId,
          consecutivo: ordenServicio.ordenServicioId.consecutivo,
          motivo: 'Orden anulada manualmente',
        });

      await queryRunner.manager.save(
        OrdenServicioIdAnulado,
        ordenServicioIdAnulado
      );

      // =========================================================
      // EMAILS
      // =========================================================

      // envio de correos que se tengan registrados en la locacion
      const emailsApp = await this.correoDefaultService.findAllByEstadoOrden(estadoAnulada.nombre);

      const emails = [...emailsApp];

      if (emails && emails.length > 0) {
        await this.notificationAnuladaEmail(
          ordenServicio,
          emails
        );
      }

      await queryRunner.commitTransaction();

      return { message: `Orden de servicio ${id} anulada correctamente` };

    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }

      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }

      this.logger.error(error);

      throw new InternalServerErrorException(`Error anulando la orden`);
    } finally {
      await queryRunner.release();
    }

  }

  // ENVIAR CORREO PARA INFORMAR ANULACION DE ORDEN DE SERVICIO
  private async notificationAnuladaEmail(
    ordenServicioData: OrdenServicio,
    emails: string[]
  ) {

    const descripcionEntidad = this.construirFraseEntidadOrden(ordenServicioData);

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">

          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">ANULACION ORDEN DE SERVICIO ${ordenServicioData.ordenServicioId.descripcionId}</h2>
          </div>

          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se ha anulado una orden de servicio para ${descripcionEntidad}. <br><br>
              Por favor, revise el <b>PDF adjunto</b> para más detalles de la orden de servicio anulada.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): anulacion orden de servicio ${ordenServicioData.ordenServicioId.descripcionId}`;

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicioData);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicioData.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`Error al enviar correo de notificacion a los emails ${emails.join(', ')}, revisar correos si estan bien escritos`);
    }

  }

  async downloadOrdenServicioPdf(id: number) {

    const ordenServicio = await this.findOneOrdenRelations(id);

    return {
      pdfDoc: this.reporteOrdenServicioService.getReporteOrdenServicio(ordenServicio),
      title: `Orden-servicio-${ordenServicio.idOrdenServicio}`
    };

  }

  async sendOrdenServicioPdf(id: number, enviarCorreoDto: EnviarCorreoDto) {

    const ordenServicio = await this.findOneOrdenRelations(id);

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicio);

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): PDF orden de servicio ${ordenServicio.ordenServicioId.descripcionId}`;

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">
          
          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">ORDEN DE SERVICIO ${ordenServicio.ordenServicioId.descripcionId}</h2>
          </div>
          
          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se envia PDF adjunto de orden de servicio <b>${ordenServicio.ordenServicioId.descripcionId}</b>. <br><br>
              Por favor, revise el <b>PDF adjunto</b> para más detalles de la orden de servicio.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const emails = enviarCorreoDto.correos.map(correo => correo.email);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicio.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`Error al enviar correo con PDF orden de servicio a los emails ${emails}, revisar correos si estan bien escritos`);
    }

  }

  async reportesInicio(months: number) {

    const now = new Date();
    let from: Date;
    let to: Date = endOfMonth(now);

    if (months === 0) {
      // Mes actual
      from = startOfMonth(now);
    } else {
      from = subMonths(now, months);
    }

    // === 1. TRAER LAS ÓRDENES DEL RANGO ===
    const ordenes = await this.ordenServicioRepository
      .createQueryBuilder('o')
      .leftJoinAndSelect('o.idEstadoOrdenServicio', 'estado')
      .leftJoinAndSelect('o.idLocacion', 'locacion')
      .leftJoinAndSelect('locacion.idCliente', 'cliente')
      .leftJoinAndSelect('o.idCliente', 'clienteDirecto')
      .leftJoinAndSelect('o.detalles', 'detalles')
      .leftJoinAndSelect('detalles.idTarifa', 'tarifa')
      .leftJoinAndSelect('tarifa.idServicio', 'servicio')
      // UNA ORDEN CUENTA PARA EL RANGO SI ESTUVO VIGENTE EN ALGUN MOMENTO DENTRO DE EL (no solo si inicio dentro del
      // rango): debe haber iniciado antes de que termine el rango, y o bien seguir indefinida (sin fecha fin) o haber
      // terminado dentro o despues de que el rango inicio. Asi, una orden indefinida creada en agosto sigue contando
      // en septiembre (y meses siguientes) mientras siga activa, y una orden que termino el 1 de septiembre cuenta en
      // septiembre (que es el mes en que se factura/liquida ese dia), aunque haya iniciado en agosto
      .where('o.fechaInicio <= :to AND (o.fechaFin IS NULL OR o.fechaFin >= :from)', { from, to })
      .getMany();

    // === 2. CÁLCULOS DE REPORTES ===

    // Total de órdenes
    const totalOrdenes = ordenes.length;

    // Total en estado TERMINADO
    const ordenesTerminadas = ordenes.filter(
      o => o.idEstadoOrdenServicio?.nombre === EstadoOrdenServicio.TERMINADO
    ).length;

    // Distribución por estado
    const distribucionEstados = ordenes.reduce((acc, o) => {
      const estado = o.idEstadoOrdenServicio?.nombre;
      acc[estado] = (acc[estado] || 0) + 1;
      return acc;
    }, {});

    // Ordenes por mes + distribución por estado: una orden cuenta en TODOS los meses del rango consultado en los que
    // estuvo vigente (no solo en el mes de su fechaInicio), ya que la liquidacion/facturacion se hace mes a mes: una
    // orden indefinida sigue contando cada mes mientras siga activa, y una orden que termina a mitad de un mes cuenta ese mes
    const mesesMap = {};
    const mesesLabels = [
      'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
      'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
    ];

    for (const o of ordenes) {

      const estado = o.idEstadoOrdenServicio?.nombre;

      const fechaInicioOrden = new Date(o.fechaInicio);
      const fechaFinOrden = o.fechaFin ? new Date(o.fechaFin) : null;

      // VIGENCIA DE LA ORDEN RECORTADA AL RANGO CONSULTADO (from/to)
      const inicioVigencia = fechaInicioOrden > from ? fechaInicioOrden : from;
      const finVigencia = fechaFinOrden && fechaFinOrden < to ? fechaFinOrden : to;

      const mesIter = new Date(inicioVigencia.getFullYear(), inicioVigencia.getMonth(), 1);
      const mesFinVigencia = new Date(finVigencia.getFullYear(), finVigencia.getMonth(), 1);

      while (mesIter <= mesFinVigencia) {

        const mes = mesesLabels[mesIter.getMonth()];

        if (!mesesMap[mes]) mesesMap[mes] = {};

        mesesMap[mes][estado] = (mesesMap[mes][estado] || 0) + 1;

        mesIter.setMonth(mesIter.getMonth() + 1);

      }
    }

    // TOP 10 SERVICIOS MÁS UTILIZADOS
    const serviciosCount: Record<string, number> = {};

    for (const o of ordenes) {
      for (const t of o.detalles) {
        const servicio = t.idTarifa.idServicio;
        if (!servicio) continue;

        const key = `${servicio.codigo} - ${servicio.descripcion}`;
        serviciosCount[key] = (serviciosCount[key] || 0) + 1;
      }
    }

    const topServicios = Object.entries(serviciosCount)
      .map(([nombre, total]) => ({ nombre, total }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);

    // TOP 10 CLIENTES
    const clientesCount: Record<string, number> = {};

    for (const o of ordenes) {
      const cliente = o.idLocacion?.idCliente ?? o.idCliente;
      if (!cliente) continue;

      clientesCount[cliente.nombre] = (clientesCount[cliente.nombre] || 0) + 1;
    }

    const topClientes = Object.entries(clientesCount)
      .map(([nombre, total]) => ({ nombre, total }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);

    // === 3. RETORNO ===
    return {
      rango: { from, to },

      totales: {
        totalOrdenes,
        ordenesTerminadas,
      },

      distribucionEstados,

      ordenesPorMes: mesesMap,

      topServicios,
      topClientes,
    };

  }

  async imprimirOrdenServicio(id: number) {

    const ordenServicio = await this.findOneOrdenRelations(id);

    const buffer = await this.reporteOrdenServicioService
      .getBufferReporteOrdenServicio(ordenServicio);

    return {
      file: buffer.toString('base64'),
      mimeType: 'application/pdf',
      fileName: `orden-${id}.pdf`
    };

  }

  // PROCESO AUTOMATICO DIARIO: lleva cada orden activa al estado que le corresponde segun sus fechas (ver
  // estadoSegunFechas). Se calcula el estado de destino directamente en vez de avanzar un paso por dia, asi una orden
  // que se salto un paso (ej: se creo o se edito con fecha de fin hoy, o el servidor estuvo apagado ese dia) igual
  // llega a su estado correcto en la siguiente ejecucion. Solo avanza, nunca devuelve una orden a un estado anterior
  async actualizarEstadosAutomaticamente() {

    // Fecha de hoy del servidor (hora local)
    const hoy = this.formatearFecha(new Date());

    // Orden de avance de los estados automaticos
    const ORDEN_ESTADOS: EstadoOrdenServicio[] = [
      EstadoOrdenServicio.PROGRAMADO,
      EstadoOrdenServicio.POR_INICIAR,
      EstadoOrdenServicio.INICIADO,
      EstadoOrdenServicio.POR_TERMINAR,
      EstadoOrdenServicio.TERMINADO,
    ];

    const estadosPorNombre = new Map<string, EstadoOrdenEntity>();

    for (const nombre of ORDEN_ESTADOS) {
      estadosPorNombre.set(nombre, await this.estadoOrdenService.findOneByName(nombre));
    }

    // =========================================================
    // TRAER ORDENES ACTIVAS
    // =========================================================

    const ordenes = await this.ordenServicioRepository.find({
      where: {
        idEstadoOrdenServicio: {
          nombre: Not(
            In([
              EstadoOrdenServicio.CANCELADA,
              EstadoOrdenServicio.ANULADA,
              EstadoOrdenServicio.TERMINADO,
            ])
          ),
        },
      },
      relations: {
        idEstadoOrdenServicio: true,
        idLocacion: true,
        ordenServicioId: true,
      },
    });

    // =========================================================
    // RECORRER ORDENES
    // =========================================================

    for (const orden of ordenes) {

      let nuevoEstado: EstadoOrdenEntity | null = null;

      try {

        const estadoActual = orden.idEstadoOrdenServicio.nombre as EstadoOrdenServicio;

        const estadoDestino = this.estadoSegunFechas(
          this.fechaYMD(orden.fechaInicio),
          this.fechaYMD(orden.fechaFin),
          hoy,
        );

        if (ORDEN_ESTADOS.indexOf(estadoDestino) > ORDEN_ESTADOS.indexOf(estadoActual)) {
          nuevoEstado = estadosPorNombre.get(estadoDestino) ?? null;
        }

        // =====================================================
        // ACTUALIZAR
        // =====================================================

        if (nuevoEstado) {

          orden.idEstadoOrdenServicio = nuevoEstado;

          await this.ordenServicioRepository.save(orden);

          // =====================================================
          // EMAILS
          // =====================================================

          const emailsApp =
            await this.correoDefaultService.findAllByEstadoOrden(
              nuevoEstado.nombre
            );

          // contactos que quieren aviso de este estado: los del puesto, o los del cliente si la orden va directo a el
          const emailsLocacion = await this.emailsContactosOrden(orden.idLocacion?.idLocacion, orden.idCliente?.idCliente, nuevoEstado.idEstadoOrdenServicio);

          const emails = [...emailsApp, ...emailsLocacion];

          if (emails.length > 0) {

            try {

              await this.notificationCambioEstadoEmail(
                orden,
                emails,
                nuevoEstado.nombre
              );

            } catch (error) {

              this.logger.error(`Error enviando correo de notificacion por cambio de estado de orden ${orden.idOrdenServicio} a ${nuevoEstado.nombre}:`, error);

            }

          }

        }

      } catch (error) {

        this.logger.error(`Error actualizando estado de orden ${orden.idOrdenServicio} a ${nuevoEstado?.nombre}:`, error);

      }

    }

  }

  // ENVIAR CORREO PARA INFORMAR CAMBIO DE ESTADO DE ORDEN DE SERVICIO
  private async notificationCambioEstadoEmail(
    ordenServicioData: OrdenServicio,
    emails: string[],
    nuevoEstado: string
  ) {

    const descripcionEntidad = this.construirFraseEntidadOrden(ordenServicioData);

    const html = `
      <div style="background-color: #f9f9f9; padding: 30px; font-family: 'Poppins', Arial, sans-serif; color: #333;">
        <div style="max-width: 600px; margin: auto; background: #ffffff; border-radius: 12px; box-shadow: 0 6px 25px rgba(0,0,0,0.1); overflow: hidden;">

          <!-- Encabezado -->
          <div style="background: linear-gradient(135deg, #003366, #0055a5); padding: 20px; text-align: center; color: #fff;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 700;">ORDEN DE SERVICIO ${ordenServicioData.ordenServicioId.descripcionId} CAMBIO DE ESTADO</h2>
          </div>

          <!-- Cuerpo -->
          <div style="padding: 25px; text-align: center;">
            <p style="font-size: 16px; line-height: 1.6; margin-bottom: 15px;">
              Buen día, se ha cambiado de estado una orden de servicio para ${descripcionEntidad}. <br><br>
              Por favor, revise el <b>PDF adjunto</b> para más detalles de la orden de servicio.
            </p>
            <p style="font-size: 15px; line-height: 1.6; color: #555;">
              Si usted no brindó su correo para el sistema de notificaciones, omita este mensaje.
            </p>
            <p style="margin-top: 20px; font-size: 15px;">Saludos,</p>
            <p style="font-size: 15px; font-weight: 600; color: #0055a5;">El equipo de GEVID</p>
          </div>
      
          <!-- Imagen -->
          <div style="text-align: center; padding: 15px;">
            <img src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQFqE70N9MCDAIq8w8xYD-KSyRc2F2I3vc2vsjFLg6qjE2a-qkUgsh9v4ks9lIOfwXbAsk&usqp=CAU" 
                  alt="videlca" 
                  style="width: 180px; height: auto; border-radius: 8px; margin-top: 10px;">
          </div>
      
          <!-- Mensaje de aplicación -->
          <div style="padding: 10px 20px; text-align: center; font-size: 13px; color: #666; font-style: italic;">
            📩 Este correo fue enviado automáticamente por la aplicación <b>GEVID</b>, no responda este mensaje.
          </div>
      
          <!-- Pie de página -->
          <div style="background: #f1f1f1; padding: 15px; text-align: center; font-size: 12px; color: #888;">
            © 2025 Videlca Ltda. - Seguridad Física y Electrónica
          </div>
          
        </div>
      </div>
      `;

    const subject = `NOTIFICACIONES VIDELCA (GEVID 👮‍♂️): orden de servicio ${ordenServicioData.ordenServicioId.descripcionId} CAMBIO DE ESTADO`;

    const ordenServicioBuffer = await this.reporteOrdenServicioService.getBufferReporteOrdenServicio(ordenServicioData);

    // VALORES REQUERIDOS PARA ENVIAR UN EMAIL
    const options: SendMailOptions = {
      to: emails,
      subject: subject,
      htmlBody: html,
      attachments: [
        {
          filename: `Orden-servicio-${ordenServicioData.ordenServicioId.descripcionId}.pdf`,
          content: ordenServicioBuffer,
          contentType: 'application/pdf',
        },
      ],
    }

    // Enviamos correo para notificar al usuario
    const isEmailSend = await this.emailService.sendEmail(options);

    if (!isEmailSend) {
      throw new InternalServerErrorException(`Error al enviar correo de notificacion a los emails ${emails.join(', ')}, revisar correos si estan bien escritos`);
    }

  }

  private handleDbExceptions(error: any) {

    if (error.errno === 1062)
      throw new BadRequestException(`El registro que intenta crear ya existe, no puede crear duplicados`);

    this.logger.error(error);

    throw new InternalServerErrorException('Unexpected error, check server logs');

  }

  // ELIMINAR TODOS LAS ORDEN DE SERVICIO
  // ESTA FUNCION ES UTILIZADA CUANDO SE EJECUTA EL SEED Y PODER LIMPIAR LA TABLA ORDEN-SERVICO
  async deleteAllOrdenesServicio() {

    const query = this.ordenServicioRepository.createQueryBuilder('orden-servicio');

    try {

      return await query
        .delete()
        .where({})
        .execute();

    } catch (error) {

      this.handleDbExceptions(error);

    }

  }

}
