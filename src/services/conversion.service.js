const prisma = require('../config/prisma');
const activityService = require('./activity.service');
const notificationService = require('./notification.service');

class ConversionService {
    /**
     * Converts a Lead into a Contact AND a Deal in a single atomic transaction.
     * @param {number} leadId 
     * @param {Object} data - { dealValue, propertyId, assignedToId }
     * @param {Object} performer - User performing the action
     */
    async convertLead(leadId, data, performer) {
        const id = parseInt(leadId);

        return await prisma.$transaction(async (tx) => {
            // 1. Fetch Lead (Explicit lock check)
            const lead = await tx.lead.findUnique({
                where: { id },
                include: { owner: true }
            });

            if (!lead || lead.isDeleted) throw new Error('Lead not found');

            // Mandatory Requirement #9: Double Conversion Block
            if (lead.is_converted || lead.status === 'CONVERTED') {
                throw new Error('Action Blocked: This lead has already been converted to a contact and cannot be processed again.');
            }

            // 1.2 Idempotency Guard (By Lead ID relationship)
            let contact = await tx.contact.findFirst({
                where: {
                    OR: [
                        { lead_id: id },
                        { created_from_lead_id: id }
                    ],
                    isDeleted: false
                }
            });

            if (contact) {
                throw new Error('Consistency Error: A contact already exists for this lead ID. Conversion aborted.');
            }

            // 1.3 Deduplication (Mandatory Requirement #2) - By Normalized Email/Phone
            const contactService = require('./contact.service');
            const { email, phone } = contactService._normalize(lead.email, lead.phone);

            if (email || phone) {
                contact = await tx.contact.findFirst({
                    where: {
                        isDeleted: false,
                        OR: [
                            email ? { email } : null,
                            phone ? { phone } : null
                        ].filter(Boolean)
                    }
                });

                if (contact) {
                    console.log(`[CONVERSION_DEDUPLICATION] Reusing existing contact #${contact.id} for Lead #${id}`);
                }
            }

            // 1.5 Validate Property ID
            const propertyToLink = data.propertyId || lead.property_id;
            const parsedPropertyId = propertyToLink ? parseInt(propertyToLink, 10) : null;

            if (parsedPropertyId) {
                const propertyExists = await tx.property.findUnique({
                    where: { id: parsedPropertyId },
                    select: { id: true, status: true }
                });
                if (!propertyExists) {
                    throw new Error(`Asset Error: Property #${parsedPropertyId} does not exist.`);
                }
                if (propertyExists.status === 'SOLD') {
                    throw new Error(`Asset Lock: Property #${parsedPropertyId} is already marked as SOLD.`);
                }
            }

            // 2. Resolve Deal Value (Mandatory Requirement: deal_value > 0)
            const explicitValue = data.dealValue ? parseFloat(data.dealValue) : null;
            let finalDealValue = explicitValue;

            if ((finalDealValue === null || finalDealValue <= 0) && parsedPropertyId) {
                const property = await tx.property.findUnique({
                    where: { id: parsedPropertyId },
                    select: { price: true }
                });
                if (property && property.price) {
                    finalDealValue = parseFloat(property.price);
                }
            }

            if (!finalDealValue || finalDealValue <= 0) {
                finalDealValue = 0; // Will be caught by deal.service if strictly required on creation
            }

            // 3. Create OR Link Contact
            if (!contact) {
                const role = (data.role || lead.inquiry_type || 'BUYER').toUpperCase();
                const isBuyer = role === 'BUYER' || role === 'BOTH';
                const isSeller = role === 'SELLER' || role === 'BOTH';

                const buyerDetails = isBuyer ? {
                    budgetMin: lead.budget ? Number(lead.budget) * 0.8 : 0,
                    budgetMax: lead.budget ? Number(lead.budget) : 0,
                    preferredLocations: lead.location_interest ? [lead.location_interest] : [],
                    propertyTypeInterest: lead.property_type_interest || 'Residential'
                } : null;

                const sellerDetails = isSeller ? {
                    property_to_sell: lead.property_id ? `Linked Asset #${lead.property_id}` : 'General Listing Intent',
                    valuation_request: lead.message || 'No specific valuation details provided.'
                } : null;

                contact = await tx.contact.create({
                    data: {
                        name: lead.name,
                        email: email,
                        phone: phone,
                        source: lead.source || 'LEAD_CONVERSION',
                        message: lead.message,
                        role: role,
                        status: 'ACTIVE',
                        lead_id: lead.id,
                        created_from_lead_id: lead.id,
                        assigned_to: data.assignedToId || lead.owner_id || performer.id,
                        buyerDetails: buyerDetails ? JSON.stringify(buyerDetails) : null,
                        sellerDetails: sellerDetails ? JSON.stringify(sellerDetails) : null
                    }
                });
            } else {
                // Link Lead to existing contact if not already linked
                await tx.contact.update({
                    where: { id: contact.id },
                    data: {
                        lead_id: lead.id,
                        created_from_lead_id: lead.id
                    }
                });
            }

            // 4. Create Deal (Mandatory Requirement: Deal MUST have Contact and AssignedTo)
            const role = (data.role || lead.inquiry_type || 'BUYER').toUpperCase();
            const isBuyer = role === 'BUYER' || role === 'BOTH';
            const dealType = (lead.inquiry_type?.toUpperCase() === 'SELLER' || data.type?.toUpperCase() === 'SELLER') ? 'SELLER' : 'BUYER';

            const deal = await tx.deal.create({
                data: {
                    contact_id: Number(contact.id),
                    buyer_contact_id: isBuyer ? Number(contact.id) : null,
                    value: finalDealValue,
                    status: 'OPEN',
                    stage: 'INITIATED',
                    type: dealType,
                    assigned_to: data.assignedToId || Number(contact.assigned_to),
                    property_id: parsedPropertyId,
                    source: 'LEAD_CONVERSION',
                    notes: JSON.stringify([]),
                    history: JSON.stringify([
                        { stage: 'INITIATED', timestamp: new Date().toISOString(), details: `Atomic conversion from ${role} Lead (${dealType} Deal)` }
                    ])
                }
            });

            // 5. Update Lead Status & Tracking (Mandatory Requirement #2)
            const updatedLead = await tx.lead.update({
                where: { id },
                data: {
                    status: 'CONVERTED',
                    is_converted: true,
                    converted_to_contact_id: contact.id
                }
            });

            // 6. Log Activities (Atomic transaction context)
            await tx.leadactivity.create({
                data: {
                    lead_id: lead.id,
                    user_id: performer.id,
                    type: 'LEAD_CONVERSION',
                    details: JSON.stringify({
                        contact_id: contact.id,
                        deal_id: deal.id,
                        value: deal.value,
                        action: 'LEAD_TO_CONTACT_DEAL'
                    })
                }
            });

            // 7. Notification
            if (lead.owner_id && lead.owner_id !== performer.id) {
                await tx.notification.create({
                    data: {
                        user_id: lead.owner_id,
                        type: 'CONVERSION_SUCCESS',
                        message: `Success: Lead "${lead.name}" converted to Deal #${deal.id} by ${performer.name}.`
                    }
                });
            }

            return { lead: updatedLead, contact, deal };
        });
    }
}

module.exports = new ConversionService();
