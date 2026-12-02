import { useState } from "react";
import { isCancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, startOfMonth, subDays } from "date-fns";
import { BookingsService } from "../api/bookings.service";
import { useAuth } from "../../../context/AuthContext";
import { useTenant } from "../../../context/TenantContext";
import { APP_CONSTANTS } from "../../../config/constants";
import { PDFService } from "../services/pdf.service";
import { toast } from "react-hot-toast";
import { getErrorMessage } from "../../../lib/errorHandler";

interface StatisticsFilters {
    startDate: string;
    endDate: string;
}

export function useStatistics() {
    const { tenant } = useTenant();
    const { user } = useAuth();
    const queryClient = useQueryClient();
    const scopeKey = ['booking-statistics', tenant?.id, user?.id] as const;
    const filtersKey = [...scopeKey, 'filters'] as const;
    const canLoadStatistics = !!tenant?.id && !!user?.id && user.tenantId === tenant.id;

    // El reporte solo permite hasta ayer
    const yesterday = format(subDays(new Date(), 1), "yyyy-MM-dd");

    const defaultFilters: StatisticsFilters = {
        startDate: format(startOfMonth(new Date()), "yyyy-MM-dd"),
        endDate: yesterday,
    };

    // Keep filters across navigation, scoped to this tenant and account.
    const { data: filters } = useQuery({
        queryKey: filtersKey,
        queryFn: () => defaultFilters,
        initialData: defaultFilters,
        enabled: false,
        gcTime: APP_CONSTANTS.QUERY.GC_TIME,
    });
    const { startDate, endDate } = filters;
    const setStartDate = (value: string) => {
        queryClient.setQueryData<StatisticsFilters>(filtersKey, previous => ({
            ...(previous ?? defaultFilters),
            startDate: value,
        }));
    };
    const setEndDate = (value: string) => {
        queryClient.setQueryData<StatisticsFilters>(filtersKey, previous => ({
            ...(previous ?? defaultFilters),
            endDate: value,
        }));
    };

    const { data, isFetching, refetch } = useQuery({
        queryKey: [...scopeKey, 'report', startDate, endDate],
        queryFn: ({ signal }) => BookingsService.getStatistics(startDate, endDate, signal),
        enabled: false,
        retry: false,
        gcTime: APP_CONSTANTS.QUERY.GC_TIME,
    });
    const stats = canLoadStatistics ? data ?? null : null;
    const loading = canLoadStatistics && isFetching;
    const [generatingPDF, setGeneratingPDF] = useState(false);

    const fetchStats = async () => {
        if (!canLoadStatistics) return;

        // Extra validation in frontend
        if (endDate > yesterday) {
            toast.error("El reporte solo puede generarse hasta el día de ayer.");
            return;
        }

        try {
            await refetch({ throwOnError: true });
        } catch (error) {
            if (!isCancelledError(error)) {
                toast.error(getErrorMessage(error));
            }
        }
    };

    // We removed the useEffect that loaded automatically on mount
    // to avoid saturating the server and comply with "On-Demand" loading

    const handleGeneratePDF = async () => {
        if (!stats || !tenant) return;
        setGeneratingPDF(true);
        try {
            await PDFService.generateStatisticsPDF(
                tenant.name,
                startDate,
                endDate,
                stats,
                tenant.logoUrl
            );
        } catch (error) {
            console.error("Failed to generate PDF", error);
            toast.error("Error al generar el PDF");
        } finally {
            setGeneratingPDF(false);
        }
    };

    return {
        startDate,
        setStartDate,
        endDate,
        setEndDate,
        stats,
        loading,
        generatingPDF,
        yesterday,
        fetchStats,
        handleGeneratePDF
    };
}
