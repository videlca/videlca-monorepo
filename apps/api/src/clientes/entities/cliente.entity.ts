import { Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn, OneToMany } from "typeorm";
import { TipoIdentificacion, TipoCliente } from "../../common/entities";
import { SubSegmentacion, Locacion } from ".";
import { Correo } from "./correo.entity";
import { NumeroPedido } from "../../liquidaciones/entities";
import { OrdenServicio } from "../../orden-servicio/entities/orden-servicio.entity";
import { Adicional } from "../../adicionales/entities/adicional.entity";
import { GrupoLiquidacion } from "../../liquidaciones/entities/grupo_liquidaciones.entity";

@Entity({name: 'cliente'})
export class Cliente {

    @PrimaryGeneratedColumn({
        type: 'int',
        name: 'idCliente',
    })
    idCliente: number;

    // numero y tipo id
    @Column({
        type: 'varchar',
        name: 'numeroIdentificacion',
        length: 50,
        unique: true 
    })
    numeroIdentificacion: string;    

    // tipo id -> relacion
    @ManyToOne(
        () => TipoIdentificacion,
        (tipoIdentificacion) => tipoIdentificacion.clientes,
        {eager: true}
    )
    @JoinColumn({name: 'idTipoIdentificacion'})
    idTipoIdentificacion: TipoIdentificacion;

    // nombre
    @Column({
        type: 'varchar',
        name: 'nombre',
        length: 100 
    })
    nombre: string;
    
    // estado
    @Column({
        type: 'boolean',
        name: 'estado',
        default: true
    })
    estado: boolean;

    // RECIBE CORREOS AUTOMATICOS (contactos) -> bool
    @Column({
        type: 'boolean',
        name: 'enviar_correos',
        default: false
    })
    enviarCorreos: boolean;

    // tipo cliente -> relacion
    @ManyToOne(
        () => TipoCliente,
        (tipoCliente) => tipoCliente.clientes,
        {
            eager: true
        }
    )
    @JoinColumn({name: 'idTipoCliente'})
    idTipoCliente: TipoCliente;

    // sub-segmentacion -> relacion
    @ManyToOne(
        () => SubSegmentacion,
        (subSegmentacion) => subSegmentacion.clientes,
        {
            eager: true,
            nullable: true
        }
    )
    @JoinColumn({name: 'idSubSegmentacion'})
    idSubSegmentacion: SubSegmentacion;
    
    // puestos -> relacion
    @OneToMany(
        () => Locacion,
        (locacion) => locacion.idCliente,
        { 
            cascade: true, 
        }
    )
    locaciones: Locacion[];
    
    // CONTACTOS QUE RECIBEN LAS NOTIFICACIONES DE LAS ORDENES ASIGNADAS DIRECTO A ESTE CLIENTE (sin puesto), cada uno
    // con los estados de la orden que le interesan. Las ordenes de un puesto usan los contactos del puesto
    @OneToMany(
        () => Correo,
        (correo) => correo.cliente,
        {
            cascade: true,
        }
    )
    correos: Correo[];

    // numeros pedido -> relacion
    @OneToMany(
        () => NumeroPedido,
        (numeroPedido) => numeroPedido.idCliente,
        {
            cascade: true,
        }
    )
    numerosPedido: NumeroPedido[];

    // ordenes de servicio asignadas directamente a este cliente (servicios de tipo "Monitoreo de alarmas") -> relacion
    @OneToMany(
        () => OrdenServicio,
        (ordenServicio) => ordenServicio.idCliente
    )
    ordenesServicio: OrdenServicio[];

    // adicionales cobrados a este cliente -> relacion
    @OneToMany(
        () => Adicional,
        (adicional) => adicional.idCliente
    )
    adicionales: Adicional[];

    // grupos de liquidacion de este cliente -> relacion
    @OneToMany(
        () => GrupoLiquidacion,
        (grupoLiquidacion) => grupoLiquidacion.idCliente
    )
    gruposLiquidacion: GrupoLiquidacion[];

}
