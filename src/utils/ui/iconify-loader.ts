import { addCollection, type IconifyJSON } from '@iconify/vue'
import collections from '../../assets/icons/studio-iconify.json' with { type: 'json' }

const localCollections = collections as unknown as IconifyJSON[]
for (const collection of localCollections) {
  addCollection(collection)
}
