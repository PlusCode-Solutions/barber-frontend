import { useState, useEffect, useRef } from "react";
import { SchedulesService } from "../../schedules/api/schedules.service";
import { BookingsService } from "../api/bookings.service";
import { useAuth } from "../../../context/AuthContext";
import { useTenant } from "../../../context/TenantContext";
import type { Closure, Schedule } from "../../schedules/types";
import { normalizeDateString, safeDate } from "../../../utils/dateUtils";
import { generateTimeSlots, timeToMinutes, minutesToTime } from "../utils/timeUtils";
import { getDay } from "date-fns";
import type { AvailabilitySlot, AdvanceRestriction, AvailabilityResponse } from "../types";

import { filterSlotsByDuration } from "../utils/availabilityRules";

interface UseBookingAvailabilityProps {
    professional: { id: string } | null | undefined;
    date: string;
    bookingIdToExclude?: string;
    durationMinutes?: number;
    serviceId?: string;
}


/**
 * Centralized hook to calculate availability.
 * Combines business rules (Tenant/Professional Schedules, Closures) with real availability (Bookings).
 */
export function useBookingAvailability({ professional, date, bookingIdToExclude, durationMinutes, serviceId }: UseBookingAvailabilityProps) {
    const { tenant } = useTenant();
    const { user } = useAuth();

    const requestSeqRef = useRef(0);

    const [availableSlots, setAvailableSlots] = useState<string[]>([]);
    const [allPotentialSlots, setAllPotentialSlots] = useState<string[]>([]);
    const [breakSlots, setBreakSlots] = useState<string[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadingSchedules, setLoadingSchedules] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const [closures, setClosures] = useState<Closure[]>([]);
    const [schedules, setSchedules] = useState<Schedule[]>([]);
    const [tenantSchedules, setTenantSchedules] = useState<Schedule[]>([]);
    const [advanceRestriction, setAdvanceRestriction] = useState<AdvanceRestriction | undefined>(undefined);
    const [blockedSlots, setBlockedSlots] = useState<Map<string, 'past' | 'advance'>>(new Map());

    // 1. Load Schedules and Closures (System)
    useEffect(() => {
        if (!professional || !tenant?.slug) {
            setLoadingSchedules(false);
            return;
        }

        setLoadingSchedules(true);
        Promise.all([
            SchedulesService.getClosures(professional.id),
            SchedulesService.getSchedules(professional.id),
            SchedulesService.getClosures(),
            SchedulesService.getSchedules()
        ]).then(([professionalClosures, schedulesData, globalClosures, tenantSchedulesData]) => {
            const closureMap = new Map<string, Closure>();
            [...globalClosures, ...professionalClosures].forEach(c => closureMap.set(c.id, c));
            setClosures(Array.from(closureMap.values()));
            setSchedules(schedulesData);
            setTenantSchedules(tenantSchedulesData);
        }).catch(() => setError("No se pudieron cargar los horarios."))
          .finally(() => setLoadingSchedules(false));
    }, [professional, tenant?.slug]);

    // 2. Calculate Slots and Check Availability
    useEffect(() => {
        if (!professional || !date) {
            setAvailableSlots([]);
            setAllPotentialSlots([]);
            setBreakSlots([]);
            setBlockedSlots(new Map());
            setAdvanceRestriction(undefined);
            setLoading(false);
            return;
        }

        // Limpieza inicial + skeleton inmediato (también al cambiar fecha)
        const requestId = ++requestSeqRef.current;
        setAvailableSlots([]);
        setAllPotentialSlots([]);
        setBreakSlots([]);
        setBlockedSlots(new Map());
        setAdvanceRestriction(undefined);
        setError(null);
        setLoading(true);

        const fetchAvailability = async () => {
            if (!tenant?.slug) {
                setLoading(false);
                return;
            }

            // Horarios base aún cargando -> mantener skeleton, sin pintar error
            if (loadingSchedules) return;

            // A. Check Closures
            const closure = closures.find(c => {
                const isDateMatch = normalizeDateString(c.date) === date;
                const isScopeMatch = !c.professionalId || (professional && c.professionalId === professional.id);
                // Only block the entire day if it is EXPLICITLY a full day closure
                const isFullDay = c.isFullDay === true || c.isFullDay === undefined;

                return isDateMatch && isScopeMatch && isFullDay;
            });

            if (closure) {
                setError(`Cerrado: ${closure.reason || 'Mantenimiento o Festivo'}`);
                setLoading(false);
                return;
            }

            // B. Validate Schedule Restrictions
            const parsedDate = safeDate(date);
            if (!parsedDate) {
                setLoading(false);
                return;
            }

            const dayOfWeek = getDay(parsedDate);
            const schedule = schedules.find(s => Number(s.dayOfWeek) === Number(dayOfWeek));
            const tenantSchedule = tenantSchedules.find(s => Number(s.dayOfWeek) === Number(dayOfWeek));

            if (!tenantSchedule || tenantSchedule.isClosed || !tenantSchedule.startTime || !tenantSchedule.endTime) {
                setAllPotentialSlots([]);
                setError(`No abrimos los ${parsedDate.toLocaleDateString('es-ES', { weekday: 'long' })}.`);
                setLoading(false);
                return;
            }

            if (schedule && !schedule.isClosed && schedule.startTime && schedule.endTime) {
                const sStart = timeToMinutes(schedule.startTime);
                const sEnd = timeToMinutes(schedule.endTime);
                const tStart = timeToMinutes(tenantSchedule.startTime);
                const tEnd = timeToMinutes(tenantSchedule.endTime);

                const startMin = Math.max(sStart, tStart);
                const endMin = Math.min(sEnd, tEnd);

                if (startMin >= endMin) {
                    setAllPotentialSlots([]);
                    setBreakSlots([]);
                } else {
                    const start = minutesToTime(startMin);
                    const end = minutesToTime(endMin);

                    // Fallback to tenant lunch times if not defined in professional schedule
                    const hasProfessionalLunch = schedule.lunchStartTime || schedule.lunchEndTime;
                    const lunchStart = hasProfessionalLunch ? schedule.lunchStartTime : tenantSchedule?.lunchStartTime;
                    const lunchEnd = hasProfessionalLunch ? schedule.lunchEndTime : tenantSchedule?.lunchEndTime;

                    const slots = generateTimeSlots(start, end, 30, lunchStart, lunchEnd);
                    setAllPotentialSlots(slots);

                    // Calculate Break Slots
                    if (lunchStart && lunchEnd) {
                        const breaks = generateTimeSlots(lunchStart, lunchEnd, 30);
                        setBreakSlots(breaks);
                    } else {
                        setBreakSlots([]);
                    }
                }
            } else {
                setAllPotentialSlots([]);
                setBreakSlots([]);
            }

            // C. Fetch Real Availability
            setLoading(true);
            try {
                if (!tenant?.slug) return;

                const isAdmin = user?.role === 'TENANT_ADMIN' || user?.role === 'SUPER_ADMIN';
                const formattedDate = parsedDate.toISOString().split('T')[0];

                const [availabilityRes, bookingsResponse] = await Promise.all([
                    BookingsService.checkAvailability(professional.id, formattedDate, undefined, serviceId, bookingIdToExclude),
                    isAdmin
                        ? BookingsService.getTenantBookings(1, 100, professional.id, formattedDate, formattedDate).catch(() => ({ data: [] }))
                        : Promise.resolve({ data: [] })
                ]);

                // Guardamos contra respuestas fuera de orden (cambio de fecha/profesional rápido)
                if (requestId !== requestSeqRef.current) return;

                const existingBookings = (bookingsResponse as any).data || [];

                const restrictionData = !Array.isArray(availabilityRes)
                    ? (availabilityRes as AvailabilityResponse)?.advanceRestriction
                    : undefined;

                if (restrictionData) {
                    setAdvanceRestriction(restrictionData);
                } else {
                    setAdvanceRestriction(undefined);
                }

                const rawSlots: AvailabilitySlot[] = Array.isArray(availabilityRes)
                    ? availabilityRes
                    : (availabilityRes?.slots || []);

                const blockedMap = new Map<string, 'past' | 'advance'>();
                rawSlots.forEach(s => {
                    if (!s.available && s.blockedBy) {
                        blockedMap.set(s.time.substring(0, 5), s.blockedBy);
                    }
                });
                setBlockedSlots(blockedMap);

                const occupiedRanges: { start: number, end: number }[] = [];
                existingBookings.forEach((b: any) => {
                    if (b.status !== 'CANCELED' && b.id !== bookingIdToExclude) {
                        const start = timeToMinutes(b.startTime);
                        let end = start + 30;
                        if (b.endTime) end = timeToMinutes(b.endTime);
                        occupiedRanges.push({ start, end });
                    }
                });

                const mappedRawSlots = rawSlots
                    .filter(s => s.available && typeof s.time === 'string')
                    .map(s => s.time.substring(0, 5));

                const finalSlots = mappedRawSlots.filter(time => {
                    const slotStart = timeToMinutes(time);
                    const slotEnd = slotStart + (durationMinutes || 30);
                    return !occupiedRanges.some(range => (slotStart < range.end) && (slotEnd > range.start));
                });

                // Helper to get effective closing/lunch
                const hasProfessionalLunchOrig = schedule?.lunchStartTime || schedule?.lunchEndTime;
                const lunchStart = hasProfessionalLunchOrig ? schedule?.lunchStartTime : tenantSchedule?.lunchStartTime;
                const lunchEnd = hasProfessionalLunchOrig ? schedule?.lunchEndTime : tenantSchedule?.lunchEndTime;

                const closingTime = (schedule?.endTime && tenantSchedule?.endTime)
                    ? (timeToMinutes(schedule.endTime) < timeToMinutes(tenantSchedule.endTime) ? schedule.endTime : tenantSchedule.endTime)
                    : (schedule?.endTime || tenantSchedule?.endTime);

                const validatedSlots = filterSlotsByDuration(
                    finalSlots,
                    durationMinutes || 30,
                    closingTime || "23:59",
                    lunchStart,
                    lunchEnd
                );

                setAvailableSlots(validatedSlots);

            } catch {
                if (requestId !== requestSeqRef.current) return;
                setError("No se pudo verificar disponibilidad.");
                setAllPotentialSlots([]);
                setBreakSlots([]);
                setBlockedSlots(new Map());
                setAdvanceRestriction(undefined);
            } finally {
                if (requestId === requestSeqRef.current) {
                    setLoading(false);
                }
            }
        };

        fetchAvailability();

    }, [professional, date, serviceId, durationMinutes, closures, schedules, tenantSchedules, tenant?.slug, user?.role, bookingIdToExclude, loadingSchedules]);

    return {
        availableSlots,
        allPotentialSlots,
        breakSlots,
        blockedSlots,
        loading,
        loadingSchedules,
        error,
        closures,
        schedules,
        tenantSchedules,
        advanceRestriction
    };
}
