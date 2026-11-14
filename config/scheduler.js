const cron = require('node-cron');
const billingManager = require('./billing');
const logger = require('./logger');
const {
    getTimezone,
    getLocalYearMonth,
    getLocalDateString,
    getStartOfLocalMonthUTC,
    getStartOfNextLocalMonthUTC,
    localDateTimeToSQLiteUTC
} = require('./timezone');

class InvoiceScheduler {
    constructor() {
        this.initScheduler();
    }

    initScheduler() {
        // Schedule monthly invoice generation on 1st of every month at 00:05
        cron.schedule('5 0 1 * *', async () => {
            try {
                logger.info('Starting automatic monthly invoice generation (00:05)...');
                await this.generateMonthlyInvoices();
                logger.info('Automatic monthly invoice generation completed');
            } catch (error) {
                logger.error('Error in automatic monthly invoice generation:', error);
            }
        }, {
            scheduled: true,
            timezone: getTimezone()
        });

        logger.info('Invoice scheduler initialized - will run on 1st of every month at 00:05');
        
        // Daily invoice generation by billing_day is disabled as per policy (only monthly on the 1st)
        logger.info('Daily invoice-by-billing_day scheduler is DISABLED (only monthly on the 1st)');
        
        // Schedule daily due date reminders at 09:00
        cron.schedule('0 9 * * *', async () => {
            try {
                logger.info('Starting daily due date reminders...');
                await this.sendDueDateReminders();
                logger.info('Daily due date reminders completed');
            } catch (error) {
                logger.error('Error in daily due date reminders:', error);
            }
        }, {
            scheduled: true,
            timezone: getTimezone()
        });
        
        logger.info('Due date reminder scheduler initialized - will run daily at 09:00');

        // Schedule voucher cleanup every 6 hours
        cron.schedule('0 */6 * * *', async () => {
            try {
                logger.info('Starting voucher cleanup...');
                await this.cleanupExpiredVoucherInvoices();
                logger.info('Voucher cleanup completed');
            } catch (error) {
                logger.error('Error in voucher cleanup:', error);
            }
        }, {
            scheduled: true,
            timezone: getTimezone()
        });
        
        logger.info('Voucher cleanup scheduler initialized - will run every 6 hours');

        // Ringkasan keuangan dan kolektor bulan sebelumnya ditangani oleh performMonthlyReset() pada tanggal 1 pukul 00:01.
        // Schedule monthly reset on 1st of every month at 00:01
        cron.schedule('1 0 1 * *', async () => {
            try {
                logger.info('Starting monthly reset process...');
                await this.performMonthlyReset();
                logger.info('Monthly reset process completed');
            } catch (error) {
                logger.error('Error in monthly reset process:', error);
            }
        }, {
            scheduled: true,
            timezone: getTimezone()
        });
        
        logger.info('Monthly reset scheduler initialized - will run on 1st of every month at 00:01');

        // Schedule daily service suspension check at 10:00
        cron.schedule('0 10 * * *', async () => {
            try {
                logger.info('Starting daily service suspension check...');
                const serviceSuspension = require('./serviceSuspension');
                await serviceSuspension.checkAndSuspendOverdueCustomers();
                logger.info('Daily service suspension check completed');
            } catch (error) {
                logger.error('Error in daily service suspension check:', error);
            }
        }, {
            scheduled: true,
            timezone: getTimezone()
        });

        // Schedule daily service restoration check at 11:00
        cron.schedule('0 11 * * *', async () => {
            try {
                logger.info('Starting daily service restoration check...');
                const serviceSuspension = require('./serviceSuspension');
                await serviceSuspension.checkAndRestorePaidCustomers();
                logger.info('Daily service restoration check completed');
            } catch (error) {
                logger.error('Error in daily service restoration check:', error);
            }
        }, {
            scheduled: true,
            timezone: getTimezone()
        });

        logger.info('Service suspension/restoration scheduler initialized - will run daily at 10:00 and 11:00');

        logger.info('Voucher cleanup scheduler initialized - will run every 6 hours');
        

    }

    async sendDueDateReminders() {
        try {
            const whatsappNotifications = require('./whatsapp-notifications');
            const invoices = await billingManager.getInvoices();
            const today = getLocalDateString();

            // Pilih invoice belum lunas yang jatuh tempo hari ini
            // berdasarkan tanggal kalender timezone aplikasi.
            const upcomingInvoices = invoices.filter(invoice => {
                if (invoice.status !== 'unpaid' || !invoice.due_date) {
                    return false;
                }
                return String(invoice.due_date).slice(0, 10) === today;
            });

            logger.info(`Found ${upcomingInvoices.length} invoices due today (${today})`);

            for (const invoice of upcomingInvoices) {
                try {
                    await whatsappNotifications.sendDueDateReminder(invoice.id);
                    logger.info(`Due date reminder sent for invoice ${invoice.invoice_number}`);
                } catch (error) {
                    logger.error(`Error sending due date reminder for invoice ${invoice.invoice_number}:`, error);
                }
            }
        } catch (error) {
            logger.error('Error in sendDueDateReminders:', error);
            throw error;
        }
    }

    async generateMonthlyInvoices() {
        try {
            // Get all active customers
            const customers = await billingManager.getCustomers();
            const activeCustomers = customers.filter(customer => 
                customer.status === 'active' && customer.package_id
            );

            logger.info(`Found ${activeCustomers.length} active customers for invoice generation`);

            for (const customer of activeCustomers) {
                try {
                                            // Get customer's package
                        const packageData = await billingManager.getPackageById(customer.package_id);
                        if (!packageData) {
                            logger.warn(`Package not found for customer ${customer.username}`);
                            continue;
                        }

                    // Check if invoice already exists for this month
                    const currentDate = new Date();
                    const { year: currentYear, month: currentMonth } = getLocalYearMonth();
                    // Batas bulan kalender aplikasi -> UTC.
                    const startOfMonth = getStartOfLocalMonthUTC(currentYear, currentMonth);
                    const startOfNextMonth = getStartOfNextLocalMonthUTC(currentYear, currentMonth);
                    
                    const existingInvoices = await billingManager.getInvoicesByCustomerAndDateRange(
                        customer.username,
                        startOfMonth,
                        startOfNextMonth
                    );

                    if (existingInvoices.length > 0) {
                        logger.info(`Invoice already exists for customer ${customer.username} this month`);
                        continue;
                    }

                    // Set due date based on customer's billing_day (1-31), capped to month's last day
                    const billingDay = (() => {
                        const v = parseInt(customer.billing_day, 10);
                        if (Number.isFinite(v)) return Math.min(Math.max(v, 1), 31);
                        return 10;
                    })();
                    const lastDayDate = new Date(Date.UTC(currentYear, currentMonth, 0));
                    const lastDayOfMonth = lastDayDate.getUTCDate();
                    const targetDay = Math.min(billingDay, lastDayOfMonth);
                    const dueDateUTC = localDateTimeToSQLiteUTC(
                        currentYear,
                        currentMonth,
                        targetDay,
                        0,
                        0,
                        0
                    );
                    const dueDate = getLocalDateString(dueDateUTC);

                    // Create invoice data with PPN calculation
                    const basePrice = packageData.price;
                    const taxRate = (packageData.tax_rate === 0 || (typeof packageData.tax_rate === 'number' && packageData.tax_rate > -1))
                        ? Number(packageData.tax_rate)
                        : 11.00; // Default 11% only when undefined/null/invalid
                    const amountWithTax = billingManager.calculatePriceWithTax(basePrice, taxRate);
                    
                    const invoiceData = {
                        customer_id: customer.id,
                        package_id: customer.package_id,
                        amount: amountWithTax, // Use price with tax
                        base_amount: basePrice, // Store base price for reference
                        tax_rate: taxRate, // Store tax rate for reference
                        due_date: dueDate,
                        notes: `Tagihan ${currentDate.toLocaleDateString('id-ID', {
                            timeZone: getTimezone(),
                            month: 'long',
                            year: 'numeric'
                        })}`,
                        invoice_type: 'monthly'
                    };

                    // Create the invoice
                    const newInvoice = await billingManager.createInvoice(invoiceData);
                    logger.info(`Created invoice ${newInvoice.invoice_number} for customer ${customer.username}`);

                    // Kirim notifikasi WhatsApp setelah invoice berhasil dibuat
                    try {
                        const whatsappNotifications = require('./whatsapp-notifications');
                        await whatsappNotifications.sendInvoiceCreatedNotification(customer.id, newInvoice.id);
                        logger.info(`WhatsApp notification sent for invoice ${newInvoice.invoice_number} to customer ${customer.username}`);
                    } catch (notificationError) {
                        logger.error(`Failed to send WhatsApp notification for invoice ${newInvoice.invoice_number}:`, notificationError);
                        // Jangan stop proses invoice generation jika notifikasi gagal
                    }

                } catch (error) {
                    logger.error(`Error creating invoice for customer ${customer.username}:`, error);
                }
            }

        } catch (error) {
            logger.error('Error in generateMonthlyInvoices:', error);
            throw error;
        }
    }

    // Generate invoices daily for customers whose billing_day is today
    async generateDailyInvoicesByBillingDay() {
        try {
            // Get all active customers
            const customers = await billingManager.getCustomers();
            const activeCustomers = customers.filter(customer => 
                customer.status === 'active' && customer.package_id
            );
            const today = new Date();
            const todayStr = getLocalDateString(today);
            const [, currentMonth, todayDay] = todayStr.split('-').map(Number);
            const { year: currentYear } = getLocalYearMonth();
            // Compute start and end of current month for duplicate checks
            // Batas bulan kalender aplikasi -> UTC.
            const startOfMonth = getStartOfLocalMonthUTC(currentYear, currentMonth);
            const startOfNextMonth = getStartOfNextLocalMonthUTC(currentYear, currentMonth);
            

            // For each active customer whose billing_day == today (capped 1-28)
            for (const customer of activeCustomers) {
                try {
                    const normalizedBillingDay = (() => {
                        const v = parseInt(customer.billing_day, 10);
                        if (Number.isFinite(v)) return Math.min(Math.max(v, 1), 28);
                        return 15;
                    })();

                    // If today matches the customer's billing day (allowing month shorter than 31)
                    if (todayDay !== normalizedBillingDay) {
                        continue;
                    }

                    // Get package
                    const packageData = await billingManager.getPackageById(customer.package_id);
                    if (!packageData) {
                        logger.warn(`Package not found for customer ${customer.username}`);
                        continue;
                    }

                    // Check if invoice already exists for this month
                    const existingInvoices = await billingManager.getInvoicesByCustomerAndDateRange(
                        customer.username,
                        startOfMonth,
                        startOfNextMonth
                    );
                    if (existingInvoices.length > 0) {
                        logger.info(`Invoice already exists for customer ${customer.username} this month (daily generator)`);
                        continue;
                    }

                    // Set due date to today's date (which equals billing_day)
                    const dueDateUTC = localDateTimeToSQLiteUTC(
                        currentYear,
                        currentMonth,
                        normalizedBillingDay,
                        0,
                        0,
                        0
                    );
                    const dueDate = getLocalDateString(dueDateUTC);

                    // Calculate amount with tax
                    const basePrice = packageData.price;
                    const taxRate = (packageData.tax_rate === 0 || (typeof packageData.tax_rate === 'number' && packageData.tax_rate > -1))
                        ? Number(packageData.tax_rate)
                        : 11.00;
                    const amountWithTax = billingManager.calculatePriceWithTax(basePrice, taxRate); // Sudah include rounding

                    const invoiceData = {
                        customer_id: customer.id,
                        package_id: customer.package_id,
                        amount: amountWithTax,
                        base_amount: basePrice,
                        tax_rate: taxRate,
                        due_date: dueDate,
                        notes: `Tagihan ${today.toLocaleDateString('id-ID', {
                            timeZone: getTimezone(),
                            month: 'long',
                            year: 'numeric'
                        })}`
                    };

                    const newInvoice = await billingManager.createInvoice(invoiceData);
                    logger.info(`(Daily) Created invoice ${newInvoice.invoice_number} for customer ${customer.username}`);

                    // Kirim notifikasi WhatsApp setelah invoice berhasil dibuat (untuk daily generation juga)
                    try {
                        const whatsappNotifications = require('./whatsapp-notifications');
                        await whatsappNotifications.sendInvoiceCreatedNotification(customer.id, newInvoice.id);
                        logger.info(`(Daily) WhatsApp notification sent for invoice ${newInvoice.invoice_number} to customer ${customer.username}`);
                    } catch (notificationError) {
                        logger.error(`(Daily) Failed to send WhatsApp notification for invoice ${newInvoice.invoice_number}:`, notificationError);
                        // Jangan stop proses invoice generation jika notifikasi gagal
                    }

                } catch (error) {
                    logger.error(`(Daily) Error creating invoice for customer ${customer.username}:`, error);
                }
            }
        } catch (error) {
            logger.error('Error in generateDailyInvoicesByBillingDay:', error);
            throw error;
        }
    }

    // Manual trigger for testing
    async triggerMonthlyInvoices() {
        try {
            logger.info('Triggering monthly invoice generation manually...');
            await this.generateMonthlyInvoices();
            logger.info('Manual monthly invoice generation completed');
            return { success: true, message: 'Monthly invoices generated successfully' };
        } catch (error) {
            logger.error('Error in manual monthly invoice generation:', error);
            throw error;
        }
    }

    // Manual trigger for monthly reset
    async triggerMonthlyReset() {
        try {
            logger.info('Triggering monthly reset manually...');
            const result = await this.performMonthlyReset();
            logger.info('Manual monthly reset completed');
            return result;
        } catch (error) {
            logger.error('Error in manual monthly reset:', error);
            throw error;
        }
    }

    async cleanupExpiredVoucherInvoices() {
        try {
            logger.info('Starting voucher cleanup process...');
            const result = await billingManager.cleanupExpiredVoucherInvoices();
            
            if (result.success) {
                if (result.cleaned > 0) {
                    logger.info(`Voucher cleanup completed: ${result.message}`);
                } else {
                    logger.info('Voucher cleanup completed: No expired invoices found');
                }
            } else {
                logger.error('Voucher cleanup failed:', result.message);
            }
            
            return result;
        } catch (error) {
            logger.error('Error in cleanupExpiredVoucherInvoices:', error);
            throw error;
        }
    }

    async generateMonthlySummary() {
        try {
            logger.info('Starting monthly summary generation...');
            const result = await billingManager.generateMonthlySummary();
            
            if (result.success) {
                logger.info(`Monthly summary generated: ${result.message}`);
            } else {
                logger.error('Monthly summary generation failed:', result.message);
            }
            
            return result;
        } catch (error) {
            logger.error('Error in generateMonthlySummary:', error);
            throw error;
        }
    }

    async performMonthlyReset() {
        try {
            logger.info('Starting monthly reset process...');
            const result = await billingManager.performMonthlyReset();
            
            if (result.success) {
                logger.info(`Monthly reset completed: ${result.message}`);
                logger.info(`Summary saved for ${result.previousYear}-${result.previousMonth}`);
                logger.info(`Reset for ${result.year}-${result.month}`);
                logger.info(`Processed ${result.collectorsProcessed} collectors`);
            } else {
                logger.error('Monthly reset failed:', result.message);
            }
            
            return result;
        } catch (error) {
            logger.error('Error in performMonthlyReset:', error);
            throw error;
        }
    }


}

module.exports = new InvoiceScheduler(); 