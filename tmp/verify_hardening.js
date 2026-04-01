const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const contactService = require('../src/services/contact.service');
const propertyService = require('../src/services/property.service');

async function verify() {
  try {
    console.log('--- Verification Started ---');

    // 1. Test Normalization
    const data = {
      name: 'Normalization Test',
      email: ' TEST@Example.COM ',
      phone: ' +39 (333) 111-2222 ',
      role: 'BUYER',
      assigned_to: 1
    };
    const created = await contactService.createContact(data, 1);
    console.log('Normalization Result:', { email: created.email, phone: created.phone });
    if (created.email === 'test@example.com' && created.phone === '+393331112222') {
        console.log('✅ Normalization: PASS');
    } else {
        console.error('❌ Normalization: FAIL');
    }

    // 2. Test Search (Before Archiving)
    const searchResultsBefore = await contactService.getAllContacts({ id: 1, role: 'SUPER_ADMIN' }, { search: 'Normalization' });
    if (searchResultsBefore.length > 0) {
        console.log('✅ Universal Search (Active): PASS');
    } else {
        console.error('❌ Universal Search (Active): FAIL');
    }

    // 3. Test Soft Delete / Archiving
    await contactService.deleteContact(created.id, { id: 1, role: 'SUPER_ADMIN' });
    const archived = await prisma.contact.findUnique({ where: { id: created.id } });
    if (archived.status === 'ARCHIVED' && archived.isDeleted) {
        console.log('✅ Soft Delete (Archiving): PASS');
    } else {
        console.error('❌ Soft Delete (Archiving): FAIL');
    }

    // 4. Test Search (After Archiving - Default excludes it)
    const searchResultsAfterDefault = await contactService.getAllContacts({ id: 1, role: 'SUPER_ADMIN' }, { search: 'Normalization' });
    if (searchResultsAfterDefault.length === 0) {
        console.log('✅ Search Filtering (Excludes Archived): PASS');
    } else {
        console.error('❌ Search Filtering (Excludes Archived): FAIL');
    }

    // 5. Test Search (After Archiving - Explicitly includes it)
    const searchResultsAfterExplicit = await contactService.getAllContacts({ id: 1, role: 'SUPER_ADMIN' }, { search: 'Normalization', status: 'ARCHIVED' });
    if (searchResultsAfterExplicit.length > 0) {
        console.log('✅ Search Filtering (Explicitly Includes Archived): PASS');
    } else {
        console.error('❌ Search Filtering (Explicitly Includes Archived): FAIL');
    }

    // 6. Test Property Owner Guard
    try {
        await propertyService.createProperty({
            title: 'Test Guard Asset',
            ownerId: created.id // Should fail because status is ARCHIVED
        }, 1);
        console.error('❌ Property Owner Guard: FAIL (Should have thrown error)');
    } catch (e) {
        console.log('✅ Property Owner Guard: PASS (Threw error as expected)');
    }

    console.log('--- Verification Complete ---');
  } catch (err) {
    console.error('Verification Script Error:', err);
  } finally {
    await prisma.$disconnect();
  }
}

verify();
