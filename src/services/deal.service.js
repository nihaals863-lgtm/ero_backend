const prisma = require('../config/prisma');
const commissionService = require('./commission.service');
const activityService = require('./activity.service');
const notificationService = require('./notification.service');
const auditService = require('./audit.service');

class DealService {
    _parseDeal(deal) {
        if (!deal) return null;
        try {
            return {
                ...deal,
                notes: typeof deal.notes === 'string' ? JSON.parse(deal.notes || '[]') : (deal.notes || []),
                history: typeof deal.history === 'string' ? JSON.parse(deal.history || '[]') : (deal.history || []),
                value: deal.value ? parseFloat(deal.value) : 0,
                // Normalization: Ensure Frontend always gets CamelCase for relations
                contactId: deal.contact_id || null,
                propertyId: deal.property_id || null,
                buyerContactId: deal.buyer_contact_id || null,
                visitDate: deal.visitDate || null,
                visitTime: deal.visitTime || null
            };
        } catch (e) {
            console.error("Deal Parse Error:", e);
            return deal;
        }
    }

    _getStages(type) {
        const BUYER_STAGES = ['INITIATED', 'VIEWING', 'OFFER', 'NEGOTIATION', 'AGREEMENT', 'WON', 'LOST'];
        const SELLER_STAGES = ['INITIATED', 'LISTING', 'MARKETING', 'VIEWINGS', 'NEGOTIATION', 'AGREEMENT', 'WON', 'LOST'];
        return type?.toUpperCase() === 'SELLER' ? SELLER_STAGES : BUYER_STAGES;
    }

    _validateTransition(currentStage, nextStage, role, type, isLegacy = false) {
        const stages = this._getStages(type);
        const normalizedCurrent = currentStage?.toUpperCase() || 'INITIATED';
        const normalizedNext = nextStage?.toUpperCase();

        // 1. Backward Compatibility
        if (isLegacy) return true;

        const currentIdx = stages.indexOf(normalizedCurrent);
        const nextIdx = stages.indexOf(normalizedNext);

        if (nextIdx === -1) return false;
        
        // Always allow moving to LOST
        if (normalizedNext === 'LOST') return true;

        // Force forward progression
        if (nextIdx < currentIdx) return false;

        // 2. Role Gating: Agent cannot move to WON (requires Manager/Admin approval)
        if (normalizedNext === 'WON' && role === 'AGENT') return false;

        return true;
    }

    async createDeal(data, performer) {
        console.log(`[DEAL_SERVICE] Creation Initiated. Data:`, data, `Performer:`, performer.id);
        const creatorId = performer.id;
        const role = performer.role?.toUpperCase();

        // 1. Structural Enforcement (Mandatory Rule #4 & #8)
        // [MODEL NORMALIZATION] Accept 'contact_id' or 'buyer_contact_id' as the principal client
        const clientId = data.contact_id || data.contactId || data.buyer_contact_id || data.buyerContactId;
        const propertyId = data.property_id || data.propertyId;
        const assignedToId = data.assigned_to || data.assignedTo || creatorId;
        const value = parseFloat(data.value || 0);

        console.log(`[DEAL_SERVICE] Resolved Entities: ClientID=${clientId}, PropID=${propertyId}, AgentID=${assignedToId}`);

        if (!clientId || !propertyId) {
            throw new Error('Protocol Violation: Professional deals MUST include both a Client (Buyer/Seller) and a Property.');
        }
        if (!assignedToId) {
            throw new Error('Authority Breach: Every deal must have an explicitly assigned Agent.');
        }

        // 2. RBAC: Agent Reassignment Guard (Rule #1)
        if (role === 'AGENT' && parseInt(assignedToId) !== creatorId) {
            throw new Error('Authority Fault: Agents are not permitted to assign deals to other team members.');
        }

        // 3. Financial Protocol (Rule #9)
        if (value <= 0) {
            throw new Error('Financial Error: Deal value must be greater than zero for professional transactions.');
        }

        // 4. Data Integrity & Role Validation (Rule #3)
        const [client, property] = await Promise.all([
            prisma.contact.findUnique({ where: { id: parseInt(clientId) } }),
            prisma.property.findUnique({ 
                where: { id: parseInt(propertyId) },
                include: { owner: true }
            })
        ]);

        if (!client || client.status !== 'ACTIVE') {
            throw new Error('Client Error: Specified Client is invalid or inactive.');
        }
        if (!property) {
            throw new Error('Asset Error: The specified Property does not exist.');
        }
        
        // [MODEL HARDENING] Immutable Deal Type Detection
        let dealType = (data.type || data.deal_type || '').toUpperCase();
        const clientRole = client.role?.toUpperCase();

        if (!dealType) {
            // Auto-detect if missing
            if (clientRole === 'SELLER') dealType = 'SELLER';
            else dealType = 'BUYER';
        }

        if (!['BUYER', 'SELLER'].includes(dealType)) {
            throw new Error(`Protocol Fault: "${dealType}" is not a valid deal type. Use BUYER or SELLER.`);
        }

        // 4.1 Contact Role Validation (Buyer Deal -> Buyer/Both, Seller Deal -> Seller/Both)
        if (dealType === 'BUYER' && !['BUYER', 'BOTH'].includes(clientRole)) {
            throw new Error(`Compatibility Fault: Cannot create a BUYER deal for a ${clientRole} contact.`);
        }
        if (dealType === 'SELLER' && !['SELLER', 'BOTH'].includes(clientRole)) {
            throw new Error(`Compatibility Fault: Cannot create a SELLER deal for a ${clientRole} contact.`);
        }

        if (property.status === 'SOLD' && dealType === 'BUYER') {
            throw new Error('Asset Lock: This property has already been sold and cannot be linked to new Buyer deals.');
        }

        // 4.2 Strict Resource Linking
        if (dealType === 'SELLER' && !propertyId) {
            throw new Error('Asset Requirement: SELLER deals (Listings) strictly require a linked Property ID.');
        }

        const isSellerDeal = dealType === 'SELLER';

        // 5. Transaction Creation
        const deal = await prisma.deal.create({
            data: {
                title: data.title || (isSellerDeal ? `Listing: ${property.title}` : `Purchase: ${property.title}`),
                stage: "INITIATED",
                priority: data.priority || "Medium",
                notes: JSON.stringify(data.notes || []),
                history: JSON.stringify([{ 
                    stage: "INITIATED", 
                    timestamp: new Date().toISOString(), 
                    details: `Professional ${isSellerDeal ? 'Listing' : 'Acquisition'} Initiated` 
                }]),
                value: value,
                type: dealType,
                contact_id: parseInt(clientId), // Primary record link
                buyer_contact_id: isSellerDeal ? null : parseInt(clientId), // Set if it is a Buyer deal
                property_id: parseInt(propertyId),
                assigned_to: parseInt(assignedToId),
                source: data.source || "MANUAL",
                is_legacy: false
            },
            include: { assignedTo: true, contact: true, property: { include: { owner: true } } }
        });

        await auditService.log({
            userId: creatorId,
            action: isSellerDeal ? 'CREATE_DEAL_LISTING' : 'CREATE_DEAL_ACQUISITION',
            entityType: 'Deal',
            entityId: deal.id,
            newValue: deal
        });

        return this._parseDeal(deal);
    }

    async getAllDeals(user) {
        const { id, role } = user;
        let deals = [];
        
        if (role === 'SUPER_ADMIN') {
            deals = await prisma.deal.findMany({
                where: { isDeleted: false },
                include: { assignedTo: true, contact: true, property: true }
            });
        } else if (role === 'MANAGER') {
            deals = await prisma.deal.findMany({
                where: {
                    isDeleted: false,
                    OR: [
                        { assigned_to: id },
                        { assignedTo: { manager_id: id } }
                    ]
                },
                include: { assignedTo: true, contact: true, property: true }
            });
        } else {
            deals = await prisma.deal.findMany({
                where: { assigned_to: id, isDeleted: false },
                include: { assignedTo: true, contact: true, property: true }
            });
        }
        return deals.map(d => this._parseDeal(d));
    }

    async getDealById(id, user) {
        const deal = await prisma.deal.findUnique({
            where: { id: parseInt(id) },
            include: { assignedTo: true, contact: true, property: true }
        });

        if (!deal || deal.isDeleted) return null;

        // RBAC Check
        if (user.role !== 'SUPER_ADMIN') {
            const isAssigned = deal.assigned_to === user.id;
            const isManagerOfAssigned = deal.assignedTo?.manager_id === user.id;
            if (!isAssigned && !isManagerOfAssigned) {
                const error = new Error("Access Denied: You do not have permission to view this deal.");
                error.status = 403;
                throw error;
            }
        }

        return this._parseDeal(deal);
    }

    async updateDeal(id, data, performer) {
        const dealId = parseInt(id);
        const currentDealRaw = await prisma.deal.findUnique({ 
            where: { id: dealId },
            include: { assignedTo: true, property: true, contact: true }
        });
        if (!currentDealRaw) throw new Error("Deal not found");
        
        const currentDeal = this._parseDeal(currentDealRaw);
        const role = performer.role.toUpperCase();

        // 0. LEGACY / ORPHAN GUARD (Mandatory Requirement #4 & #9)
        if (currentDealRaw.is_legacy_invalid || !currentDealRaw.contact) {
            if (role !== 'SUPER_ADMIN' && role !== 'MANAGER') {
                throw new Error("Record Locked: This is a legacy or orphan deal. Only a Manager or Admin can fix the contact link to unlock it.");
            }
        }

        // 1. RBAC & Transition Hardening
        if (role !== 'SUPER_ADMIN') {
            const isOwner = currentDeal.assigned_to === performer.id;
            const isManagerOfOwner = currentDeal.assignedTo?.manager_id === performer.id;

            if (!isOwner && !isManagerOfOwner) {
                throw new Error("Access Denied: You do not have permission to modify this deal.");
            }
        }

        // 1.2 Resource Modification Guard: Agent cannot change critical fields
        if (role === 'AGENT') {
            const blocked = ['type', 'deal_type', 'value', 'assigned_to', 'assignedTo', 'contact_id', 'buyer_contact_id'];
            const attempt = Object.keys(data).filter(k => blocked.includes(k));
            if (attempt.length > 0) {
                throw new Error(`Authority Breach: Role 'AGENT' is restricted from modifying ${attempt.join(', ')}. Please contact a Manager.`);
            }
        }

        // 2. Stage Transition Protocol
        const isOverride = (data.isOverride || data.isAdminAction) && (role === 'SUPER_ADMIN' || role === 'MANAGER');
        
        if (data.stage && data.stage !== currentDeal.stage && !isOverride) {
            const stages = this._getStages(currentDeal.type);
            const currentIdx = stages.indexOf(currentDeal.stage?.toUpperCase() || 'INITIATED');
            const isLegacyTransition = currentIdx === -1; 

            if (!this._validateTransition(currentDeal.stage, data.stage, role, currentDeal.type, isLegacyTransition)) {
                throw new Error(`Protocol Fault: Invalid transition from ${currentDeal.stage} to ${data.stage} for ${currentDeal.type} pipeline. Role: ${role}`);
            }
        }

        // 3. Financial Safeguards
        const newValue = data.value !== undefined ? parseFloat(data.value) : currentDeal.value;
        if ((data.stage === 'WON' || data.status === 'WON') && newValue <= 0) {
            throw new Error("Financial Lock: Deal value must be > 0 before closing.");
        }

        // 4. Atomic WON Closing (Mandatory Requirement #6 & Conflict Resolution Rule #2)
        const isClosingAsWon = (data.status === 'WON' || data.stage === 'WON') && currentDeal.status !== 'WON';
        
        if (isClosingAsWon) {
            if (role === 'AGENT' && !isOverride) throw new Error("Access Denied: Agents cannot close deals as WON.");
            
            const targetPropertyId = data.propertyId ? parseInt(data.propertyId) : currentDeal.property_id;
            if (!targetPropertyId) throw new Error("Asset Requirement: A Property must be linked before closing.");

            return await prisma.$transaction(async (tx) => {
                // 4.1 Asset Protection: Ensure property isn't sold
                const property = await tx.property.findUnique({ 
                    where: { id: targetPropertyId }
                });
                if (property?.status === 'SOLD') throw new Error("Asset Lock: This property is already SOLD.");

                // 4.2 Close the winning Deal
                const updated = await tx.deal.update({
                    where: { id: dealId },
                    data: {
                        status: 'WON',
                        stage: 'WON',
                        value: newValue,
                        property_id: targetPropertyId,
                        is_legacy: false, // Transition to modern model on close
                        history: JSON.stringify([
                            ...currentDeal.history,
                            { stage: 'WON', timestamp: new Date().toISOString(), performer: performer.name }
                        ])
                    },
                    include: { assignedTo: true, contact: true, property: true }
                });

                // 4.3 Conflict Resolution: Mark all OTHER open deals for this property as LOST
                const conflictCount = await tx.deal.updateMany({
                    where: {
                        property_id: targetPropertyId,
                        id: { not: dealId },
                        status: 'OPEN',
                        isDeleted: false
                    },
                    data: {
                        status: 'LOST',
                        stage: 'LOST',
                        lostReason: `Property SOLD via Deal #${dealId}`
                    }
                });

                if (conflictCount.count > 0) {
                    console.log(`[CONFLICT_RESOLVER] Automated resolution: ${conflictCount.count} competing deals marked LOST for Property #${targetPropertyId}`);
                }

                // 4.4 Update Property Status
                await tx.property.update({
                    where: { id: targetPropertyId },
                    data: { status: 'SOLD' }
                });

                // 4.5 Commission Calculation & Idempotency (Rule #6 & #8)
                const existingComm = await tx.commission.findFirst({ where: { deal_id: dealId } });
                if (!existingComm) {
                    await commissionService.createCommissionInTransaction(tx, {
                        deal_id: updated.id,
                        agent_id: updated.assigned_to,
                        // Amount is auto-calculated from property.commissionValue in service
                    });
                }

                return this._parseDeal(updated);
            });
        }

        // 5. Generic Update & REOPEN Logic
        const updateData = { ...data };
        delete updateData.isOverride;
        delete updateData.isAdminAction;

        if (data.value !== undefined) updateData.value = parseFloat(data.value);
        if (data.propertyId) updateData.property_id = parseInt(data.propertyId);
        if (data.contact_id) updateData.contact_id = parseInt(data.contact_id);
        if (data.assigned_to) updateData.assigned_to = parseInt(data.assigned_to);
        
        // REOPEN Logic: If status is explicitly changed back to OPEN or stage changed from terminal to active
        const isReopeningFromLost = currentDeal.status === 'LOST' && (data.status === 'OPEN' || (data.stage && data.stage !== 'LOST'));
        const isReopeningFromWon = currentDeal.status === 'WON' && (data.status === 'OPEN' || (data.stage && data.stage !== 'WON'));

        if (isReopeningFromLost || isReopeningFromWon) {
            if (role !== 'SUPER_ADMIN' && role !== 'MANAGER') {
                throw new Error("Authority Breach: Only Managers or Admins can REOPEN closed deals.");
            }
            updateData.status = 'OPEN';
            if (isReopeningFromLost) updateData.lostReason = null;
        }

        // Handle Visit Data (Mandatory Workflow Support)
        if (data.visitDate) updateData.visitDate = new Date(data.visitDate);
        if (data.visitTime !== undefined) updateData.visitTime = data.visitTime;
        
        // Auto-clear legacy invalid if contact is fixed
        if (updateData.contact_id) updateData.is_legacy_invalid = false;

        if (data.stage && data.stage !== currentDeal.stage) {
            updateData.history = JSON.stringify([
                ...currentDeal.history,
                { 
                    stage: data.stage, 
                    timestamp: new Date().toISOString(), 
                    prev: currentDeal.stage,
                    type: isOverride ? 'ADMIN_OVERRIDE' : 'WORKFLOW_TRANSITION'
                }
            ]);
        }

        const updated = await prisma.$transaction(async (tx) => {
            // If reopening from WON, revert property status to AVAILABLE
            if (isReopeningFromWon && currentDeal.property_id) {
                await tx.property.update({
                    where: { id: currentDeal.property_id },
                    data: { status: 'AVAILABLE' }
                });
                console.log(`[REOPEN_PROTOCOL] Reverting Property #${currentDeal.property_id} to AVAILABLE due to Deal Reopen.`);
            }

            const result = await tx.deal.update({
                where: { id: dealId },
                data: updateData,
                include: { assignedTo: true, contact: true, property: true }
            });

            // AUDIT Detailed Changes (If Admin Action)
            if (isOverride || data.isAdminAction) {
                const auditedFields = ['value', 'property_id', 'contact_id', 'assigned_to', 'stage', 'status'];
                for (const field of auditedFields) {
                    if (data[field] !== undefined || updateData[field] !== undefined) {
                        const oldVal = currentDealRaw[field];
                        const newVal = result[field];
                        if (oldVal !== newVal) {
                            await auditService.log({
                                userId: performer.id,
                                action: isOverride ? 'ADMIN_OVERRIDE' : 'ADMIN_CORRECTION',
                                entityType: 'Deal',
                                entityId: dealId,
                                oldValue: { [field]: oldVal },
                                newValue: { [field]: newVal },
                                tx
                            });
                        }
                    }
                }
            }

            return result;
        });

        return this._parseDeal(updated);
    }

    async addNote(id, noteText, userId) {
        const currentDealRaw = await prisma.deal.findUnique({ where: { id: parseInt(id) } });
        const currentDeal = this._parseDeal(currentDealRaw);
        const notes = Array.isArray(currentDeal.notes) ? currentDeal.notes : [];
        
        const updated = await prisma.deal.update({
            where: { id: parseInt(id) },
            data: {
                notes: JSON.stringify([
                    ...notes,
                    { id: Date.now(), text: noteText, userId, timestamp: new Date().toISOString() }
                ])
            },
            include: { assignedTo: true, contact: true, property: true }
        });
        return this._parseDeal(updated);
    }

    async deleteDeal(id, user) {
        if (user.role === 'AGENT') {
            const error = new Error("Agents are not permitted to delete deals. Please mark as Lost or Closed.");
            error.status = 403;
            throw error;
        }

        const deletedDeal = await prisma.deal.update({
            where: { id: parseInt(id) },
            data: {
                isDeleted: true,
                deletedAt: new Date(),
                deletedBy: user.id
            }
        });

        await auditService.log({
            userId: user.id,
            action: 'DELETE_DEAL',
            entityType: 'Deal',
            entityId: parseInt(id),
            newValue: { isDeleted: true }
        });

        return deletedDeal;
    }
}

module.exports = new DealService();
